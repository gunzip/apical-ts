import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, type Hash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isProcessAlive, PRUNE_LOCK_DIR } from "./cache-lock.js";
import {
  DEFAULT_PRUNE_GRACE_MS,
  exists,
  pinAndPrune,
  pinVerifiedCacheEntry,
  publishStaging,
  readerScope,
  removeStaleStaging,
} from "./cache-prune.js";
import { buildFacade, buildTextModule, producedModules } from "./facade.js";
import {
  assertUrlSafeFormatOverridePaths,
  normalizeGeneratorOptions,
  type ExtraPropsMode,
  type GeneratorOptions,
  type NormalizedGeneratorOptions,
  type StringFormatOverride,
} from "./options.js";
import {
  collectSpecInputs,
  type SpecFileEntry,
  type SpecInputs,
} from "./refs.js";
import {
  assertOpenApiYamlValid,
  documentLooksLikeOpenApi,
  parseSpecContent,
  readSpecFile,
} from "./spec.js";

/**
 * Bumped when the generated layout or the facade changes, so a newer mapper
 * never reuses a cache written by an older one.
 */
const CACHE_FORMAT = 3;

const CACHE_DIR_ENV = "APICAL_CACHE_DIR";

/** A spec edited (or regenerated) while we generate is retried this many times. */
const MAX_GENERATION_ATTEMPTS = 3;

export interface GenerateInput {
  extraProps?: ExtraPropsMode;
  formatOverrides?: StringFormatOverride[];
  generateClient: boolean;
  generateRoutes?: boolean;
  generateServer?: boolean;
  input: string;
  inputContent?: string;
  output: string;
}

export type GenerateFn = (options: GenerateInput) => Promise<unknown>;

export interface VirtualModuleResult {
  code: string;
  /**
   * Existing local files whose change invalidates the build: the entry spec
   * plus every resolved `$ref` target.
   */
  watchFiles: string[];
  /**
   * Nearest existing directories of `$ref` targets that do not exist yet, so
   * creating one invalidates the build.
   */
  watchDirs: string[];
}

export interface EnsureGeneratedOptions extends GeneratorOptions {
  /** Base directory for resolving relative `cacheDir`/`formatOverrides` paths and the default cache root. */
  baseDir?: string;
  /** Overrides the default cache root (beside a project-local spec, else `<baseDir>/.apical`). */
  cacheDir?: string;
  /**
   * Optional in-memory content of `specPath` (e.g. an unsaved editor buffer
   * supplied by TypeScript's content-mapper `transform` request). When set,
   * generation hashes and parses this content instead of reading `specPath`
   * from disk, while still resolving relative `$ref`s against `specPath`.
   */
  content?: string;
  /** Seam for tests; defaults to the real apical-ts pipeline. */
  generate?: GenerateFn;
  /** Seam for tests; checks whether a PID is still running. */
  isProcessAlive?: (pid: number) => boolean;
  /** Minimum age (ms) before older cache revisions for the same spec/options are pruned. */
  pruneGraceMs?: number;
}

export interface VirtualModuleOptions extends EnsureGeneratedOptions {
  /** Percent-encode specifiers for URL-based resolvers (the Node ESM hook). */
  urlSpecifiers?: boolean;
}

const require = createRequire(import.meta.url);

/**
 * One generation per output directory, shared by every concurrent caller.
 *
 * The stored value is only used for its settlement: a caller waiting on it
 * does not trust the resolved directory, because the shared run may have
 * retried under a key derived from a newer spec revision.
 */
const inFlight = new Map<string, Promise<unknown>>();

const isInFlight = (entryDir: string): boolean => inFlight.has(entryDir);

const stdoutSuppressed = new AsyncLocalStorage<boolean>();
let suppressing = 0;
let originalWrite: typeof process.stdout.write | undefined;

/**
 * apical-ts reports progress on stdout. Inside a stdio JSON-RPC channel that
 * would corrupt the framing, so generation runs with stdout pointing at stderr.
 *
 * `AsyncLocalStorage` scopes redirection to async work started inside
 * `withStdoutSuppressed` so unrelated host writes on `stdout` are left alone,
 * while the counter keeps concurrent generations from restoring the stream out
 * of order.
 */
export async function withStdoutSuppressed<T>(
  fn: () => Promise<T>,
): Promise<T> {
  if (suppressing === 0) {
    const orig = process.stdout.write;
    originalWrite = orig;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (stdoutSuppressed.getStore()) {
        return (process.stderr.write as (...args: unknown[]) => boolean)(
          chunk,
          ...rest,
        );
      }
      return (orig as (...args: unknown[]) => boolean).call(
        process.stdout,
        chunk,
        ...rest,
      );
    }) as typeof process.stdout.write;
  }
  suppressing += 1;
  try {
    return await stdoutSuppressed.run(true, fn);
  } finally {
    suppressing -= 1;
    if (suppressing === 0 && originalWrite) {
      process.stdout.write = originalWrite;
      originalWrite = undefined;
    }
  }
}

export function craftVersion(): string {
  try {
    const manifest = require("@apical-ts/craft/package.json") as {
      version?: string;
    };
    return manifest.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function defaultGenerate(options: GenerateInput): Promise<unknown> {
  const entry = resolveCraftEntry();
  const { generate } = (await import(pathToFileURL(entry).href)) as {
    generate: GenerateFn;
  };
  return generate(options);
}

/**
 * Published `@apical-ts/craft` versions older than the one that added the
 * `./generate` export only ship `dist/generate.mjs`, so fall back to that file
 * instead of failing on a subpath Node refuses to resolve.
 */
export function resolveCraftEntry(
  baseUrl: string = import.meta.url,
  resolve: (id: string) => string = createRequire(baseUrl).resolve,
): string {
  try {
    return resolve("@apical-ts/craft/generate");
  } catch {
    // Falls through to the legacy layout below.
  }
  try {
    const manifest = resolve("@apical-ts/craft/package.json");
    const legacy = path.join(path.dirname(manifest), "dist/generate.mjs");
    if (existsSync(legacy)) {
      return legacy;
    }
  } catch {
    // No manifest either: report the install problem below.
  }
  throw new Error(
    "Cannot resolve @apical-ts/craft/generate. Install @apical-ts/craft next to @apical-ts/content-mapper and build it (pnpm build) before generating.",
  );
}

function resolveConsumerFormatOverrides(
  options: NormalizedGeneratorOptions,
  baseDir: string,
): NormalizedGeneratorOptions {
  const consumerPackageUrl = pathToFileURL(
    path.join(baseDir, "package.json"),
  ).href;
  return {
    ...options,
    formatOverrides: options.formatOverrides.map((override) => {
      if (
        override.import.kind !== "module" ||
        !override.import.specifier.startsWith("#")
      ) {
        return override;
      }

      try {
        return {
          ...override,
          import: {
            kind: "path",
            path: fileURLToPath(
              import.meta.resolve(
                override.import.specifier,
                consumerPackageUrl,
              ),
            ),
          },
        };
      } catch (error) {
        throw new Error(
          `Unable to resolve formatOverride "${override.import.specifier}" for format "${override.format}" from ${baseDir}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }),
  };
}

async function findNodeModulesDirectory(
  baseDir: string,
): Promise<string | undefined> {
  let directory = path.resolve(baseDir);
  let fallback: string | undefined;
  for (;;) {
    const candidate = path.join(directory, "node_modules");
    try {
      if ((await stat(candidate)).isDirectory()) {
        fallback ??= candidate;
        if (await exists(path.join(candidate, "zod"))) {
          return candidate;
        }
      }
    } catch {
      // Continue walking toward the filesystem root.
    }

    const parent = path.dirname(directory);
    if (parent === directory) {
      return fallback;
    }
    directory = parent;
  }
}

/**
 * Returns `nodeModulesDir` when `cacheRoot` sits outside its owning project
 * root and therefore needs a `node_modules` symlink inside the generated cache.
 */
function resolveExternalNodeModules(
  cacheRoot: string,
  nodeModulesDir: string | undefined,
): string | undefined {
  if (!nodeModulesDir) {
    return undefined;
  }
  const projectRoot = path.dirname(nodeModulesDir);
  const resolvedCacheRoot = path.resolve(cacheRoot);
  if (
    resolvedCacheRoot === projectRoot ||
    isInsideDirectory(projectRoot, resolvedCacheRoot)
  ) {
    return undefined;
  }
  return path.resolve(nodeModulesDir);
}

async function linkProjectDependencies(
  outputDir: string,
  nodeModulesDir: string | undefined,
): Promise<void> {
  if (!nodeModulesDir) {
    return;
  }

  // Node and TypeScript walk ancestor directories on their own, so a local
  // cache under the project root needs no symlink (and adding one creates a
  // cycle into the parent node_modules).
  const projectRoot = path.dirname(nodeModulesDir);
  const resolvedOut = path.resolve(outputDir);
  if (
    resolvedOut === projectRoot ||
    isInsideDirectory(projectRoot, resolvedOut)
  ) {
    return;
  }

  await mkdir(outputDir, { recursive: true });
  const linkPath = path.join(outputDir, "node_modules");
  try {
    const linkStats = await lstat(linkPath);
    if (!linkStats.isSymbolicLink()) {
      return;
    }
    const currentTarget = path.resolve(
      path.dirname(linkPath),
      await readlink(linkPath),
    );
    if (currentTarget === nodeModulesDir) {
      return;
    }
    await rm(linkPath, { force: true });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }

  try {
    await symlink(nodeModulesDir, linkPath, "junction");
  } catch (error) {
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "EEXIST"
    ) {
      throw error;
    }
    const linkStats = await lstat(linkPath);
    if (
      !linkStats.isSymbolicLink() ||
      path.resolve(path.dirname(linkPath), await readlink(linkPath)) !==
        nodeModulesDir
    ) {
      throw error;
    }
  }
}

function updateHashWithGeneratorOptions(
  hash: Hash,
  generatorOptions?: NormalizedGeneratorOptions,
): void {
  if (generatorOptions?.extraProps && generatorOptions.extraProps !== "strip") {
    hash.update(`\0extraProps:${generatorOptions.extraProps}`);
  }
  // Server generation changes the schemas output too (request body maps), so
  // both flags belong in the key even though routes alone only adds facade
  // targets.
  if (generatorOptions?.includeRoutes) {
    hash.update("\0includeRoutes");
  }
  if (generatorOptions?.includeServer) {
    hash.update("\0includeServer");
  }

  for (const override of generatorOptions?.formatOverrides ?? []) {
    hash.update(`\0format:${override.format}\0${override.importName}\0`);
    if (override.import.kind === "path") {
      hash.update(`path:${override.import.path}`);
    } else {
      hash.update(`module:${override.import.specifier}`);
    }
  }
}

/**
 * Stable fingerprint of normalized generator options (`extraProps`,
 * `formatOverrides`, and any external `node_modules` symlink target), used to
 * scope cache pruning to matching consumer configurations.
 */
function optionsFingerprint(
  generatorOptions?: NormalizedGeneratorOptions,
  linkedNodeModulesDir?: string,
): string {
  const hash = createHash("sha256").update(
    `apical-content-mapper-options:${CACHE_FORMAT}`,
  );
  updateHashWithGeneratorOptions(hash, generatorOptions);
  if (linkedNodeModulesDir !== undefined) {
    hash.update(`\0nodeModules:${linkedNodeModulesDir}`);
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * Cache key for one revision of a spec, its transitively referenced local
 * `$ref` files, and normalized generator options. Includes the apical-ts
 * version so an upgrade regenerates instead of serving output from the
 * previous engine, the resolved spec path so two specs with identical bytes
 * never share an output directory, and `linkedNodeModulesDir` when an external
 * cache links back to a consumer's `node_modules`.
 */
export function cacheKey(
  content: Buffer | string,
  version: string = craftVersion(),
  referencedFiles: ReadonlyArray<
    Pick<SpecFileEntry, "content" | "relativePath">
  > = [],
  generatorOptions?: NormalizedGeneratorOptions,
  specPath?: string,
  linkedNodeModulesDir?: string,
): string {
  const hash = createHash("sha256")
    .update(`apical-content-mapper:${CACHE_FORMAT}\0`)
    .update(version)
    .update("\0");

  if (specPath !== undefined) {
    hash.update("\0spec:");
    hash.update(specPath);
  }

  hash.update(content);

  for (const ref of referencedFiles) {
    hash.update("\0ref:");
    hash.update(ref.relativePath);
    hash.update("\0");
    if (ref.content === null) {
      hash.update("missing");
    } else {
      hash.update("present:");
      hash.update(ref.content);
    }
  }

  updateHashWithGeneratorOptions(hash, generatorOptions);

  if (linkedNodeModulesDir !== undefined) {
    hash.update(`\0nodeModules:${linkedNodeModulesDir}`);
  }

  return hash.digest("hex").slice(0, 16);
}

/** True when any path segment is exactly `node_modules`, on either separator style. */
function hasNodeModulesSegment(target: string): boolean {
  return target.split(/[\\/]/).some((segment) => segment === "node_modules");
}

/** True when `target` is a strict descendant of `directory`. */
function isInsideDirectory(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Cache root for `specPath` when the caller passes no explicit `cacheDir`.
 *
 * A project-local spec (one inside `baseDir`) gets a cache beside it, where
 * relative imports keep resolving. A spec from outside the project cannot use
 * that location: the generated code would sit away from the consuming project's
 * `node_modules`, so type checking and Node execution could not resolve its
 * dependencies. Such a spec, and one imported from an installed package under
 * `node_modules` (where Node refuses to strip types), gets the cache under
 * `baseDir` instead. If that is inside `node_modules` too, the caller has to
 * choose a directory. `APICAL_CACHE_DIR` always wins and is never rewritten.
 */
export function defaultCacheRoot(
  specPath: string,
  baseDir: string = process.cwd(),
): string {
  const resolvedBaseDir = path.resolve(baseDir);
  const override = process.env[CACHE_DIR_ENV];
  if (override) {
    return path.resolve(resolvedBaseDir, override);
  }

  const resolvedSpec = path.resolve(specPath);
  const besideSpec = path.join(path.dirname(resolvedSpec), ".apical");
  if (
    isInsideDirectory(resolvedBaseDir, resolvedSpec) &&
    !hasNodeModulesSegment(besideSpec)
  ) {
    return besideSpec;
  }

  const fallback = path.join(resolvedBaseDir, ".apical");
  if (!hasNodeModulesSegment(fallback)) {
    return fallback;
  }

  throw new Error(
    `Cannot place the generated cache for ${resolvedSpec}: neither its directory nor the base directory (${resolvedBaseDir}) is outside node_modules, where Node refuses to strip types. Set cacheDir (or the APICAL_CACHE_DIR environment variable) to a directory outside node_modules.`,
  );
}

/**
 * Outcome of one generation attempt. `published: false` means the inputs moved
 * or the pin lost a race; `lockBusy` marks the latter so the caller reports
 * lock contention rather than misleading "inputs kept changing".
 */
type GenerationOutcome =
  | { inputs: SpecInputs; published: true }
  | { inputs: SpecInputs; published: false; lockBusy: boolean };

interface GenerateAndPublishParams {
  checkAlive: (pid: number) => boolean;
  generate: GenerateFn;
  generatorOptions: NormalizedGeneratorOptions | undefined;
  inputContent: string | undefined;
  inputs: SpecInputs;
  key: string;
  linkedNodeModulesDir: string | undefined;
  outDir: string;
  pruneGraceMs: number;
  scope: string;
  specPath: string;
}

/**
 * Generates `inputs` into `staging`, then publishes only after the inputs on
 * disk still match `key`.
 *
 * The check runs after `generate()` because apical-ts re-reads the spec and
 * its `$ref` files from disk: a file edited mid-generation would otherwise
 * publish revision B's output under revision A's key. Writing `.complete`,
 * publishing and pinning all happen only for a verified key.
 */
async function generateAndPublish({
  checkAlive,
  generate,
  generatorOptions,
  inputContent,
  inputs,
  key,
  linkedNodeModulesDir,
  outDir,
  pruneGraceMs,
  scope,
  specPath,
}: GenerateAndPublishParams): Promise<GenerationOutcome> {
  const cacheRoot = path.dirname(outDir);
  await mkdir(cacheRoot, { recursive: true });
  await removeStaleStaging(cacheRoot, checkAlive);

  if (await exists(path.join(outDir, ".complete"))) {
    // Another caller published this revision while we were queued. Pin it and
    // return only if it is still there under the lock.
    const pin = await pinVerifiedCacheEntry({
      cacheName: key,
      cacheRoot,
      checkAlive,
      scope,
    });
    if (pin === "pinned") {
      await linkProjectDependencies(outDir, linkedNodeModulesDir);
      return { inputs, published: true };
    }
    if (pin === "lock-busy") {
      // Regenerating while another process holds the lock only wastes work:
      // the pin would fail again. Report a retryable miss instead.
      return { inputs, published: false, lockBusy: true };
    }
  }

  // Measured before generating: a slow run that started earlier therefore
  // carries an older timestamp and can never prune a newer revision.
  const createdAt = Date.now();
  const staging = `${outDir}.staging-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  await rm(staging, { recursive: true, force: true });
  try {
    const generateInput: GenerateInput = {
      generateClient: true,
      ...(generatorOptions?.includeRoutes ? { generateRoutes: true } : {}),
      ...(generatorOptions?.includeServer ? { generateServer: true } : {}),
      input: specPath,
      ...(inputContent !== undefined ? { inputContent } : {}),
      output: staging,
      ...(generatorOptions?.extraProps !== undefined
        ? { extraProps: generatorOptions.extraProps }
        : {}),
      ...(generatorOptions && generatorOptions.formatOverrides.length > 0
        ? { formatOverrides: generatorOptions.formatOverrides }
        : {}),
    };
    await generate(generateInput);
    await linkProjectDependencies(staging, linkedNodeModulesDir);

    const recheck =
      inputContent !== undefined
        ? await collectSpecInputs(specPath, inputs.entryContent)
        : await collectSpecInputs(specPath);
    const recheckedKey = cacheKey(
      recheck.entryContent,
      craftVersion(),
      recheck.referencedFiles,
      generatorOptions,
      specPath,
      linkedNodeModulesDir,
    );
    if (recheckedKey !== key) {
      await rm(staging, { recursive: true, force: true });
      return { inputs: recheck, published: false, lockBusy: false };
    }

    const optionsKey = optionsFingerprint(
      generatorOptions,
      linkedNodeModulesDir,
    );
    await writeFile(
      path.join(staging, ".complete"),
      JSON.stringify({ createdAt, key, options: optionsKey, spec: specPath }),
      "utf8",
    );
    await publishStaging(staging, outDir);
    const pin = await pinAndPrune({
      cacheName: key,
      cacheRoot,
      checkAlive,
      createdAt,
      isInFlight,
      optionsKey,
      pruneGraceMs,
      scope,
      specPath,
    });
    if (pin !== "pinned") {
      return {
        inputs: recheck,
        published: false,
        lockBusy: pin === "lock-busy",
      };
    }
    return { inputs: recheck, published: true };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Raised when the spec keeps moving under the generator. */
function inputsKeptChanging(resolvedSpec: string): Error {
  return new Error(
    `Inputs for ${resolvedSpec} kept changing while generating; gave up after ${MAX_GENERATION_ATTEMPTS} attempts. Stop whichever process is rewriting the spec or its $ref files and retry.`,
  );
}

/**
 * Raised when the prune lock stayed busy for every attempt. Reported apart from
 * `inputsKeptChanging` because nothing is rewriting the spec: another process
 * (or a crashed one whose owner record is unreadable) holds the lock.
 */
function pruneLockBusy(resolvedSpec: string, cacheRoot: string): Error {
  return new Error(
    `Could not pin the generated cache for ${resolvedSpec}: ${path.join(cacheRoot, PRUNE_LOCK_DIR)} stayed busy for ${MAX_GENERATION_ATTEMPTS} attempts. Another process may still be generating or pruning; retry once it finishes.`,
  );
}

interface EnsuredGeneration {
  /** Directory holding the published revision's client and schemas. */
  outDir: string;
  /** Entry bytes of the snapshot the returned revision was verified against. */
  entryContent: Buffer;
  watchFiles: string[];
  watchDirs: string[];
  /** Options the returned revision was generated with, so facade targets match. */
  generatorOptions: NormalizedGeneratorOptions;
}

async function ensureGeneratedForInputs(
  specPath: string,
  initialInputs: SpecInputs,
  options: EnsureGeneratedOptions = {},
): Promise<EnsuredGeneration> {
  const resolvedSpec = path.resolve(specPath);
  const consumerBaseDir = path.resolve(options.baseDir ?? process.cwd());
  const normalizedOptions = resolveConsumerFormatOverrides(
    normalizeGeneratorOptions(options, consumerBaseDir),
    consumerBaseDir,
  );
  const cacheRoot = options.cacheDir
    ? path.resolve(consumerBaseDir, options.cacheDir)
    : defaultCacheRoot(resolvedSpec, options.baseDir);
  const nodeModulesDir = await findNodeModulesDirectory(consumerBaseDir);
  const externalNodeModulesDir = resolveExternalNodeModules(
    cacheRoot,
    nodeModulesDir,
  );
  const generate = options.generate ?? defaultGenerate;
  const checkAlive = options.isProcessAlive ?? isProcessAlive;
  const pruneGraceMs = options.pruneGraceMs ?? DEFAULT_PRUNE_GRACE_MS;
  const optionsKey = optionsFingerprint(
    normalizedOptions,
    externalNodeModulesDir,
  );
  const scope = readerScope(resolvedSpec, optionsKey);

  let inputs = initialInputs;
  let attempts = 0;
  // Cause of the last miss, so the exhausted-attempts error names the real one.
  let lastMiss: "inputs" | "lock-busy" = "inputs";
  const exhausted = (): Error =>
    lastMiss === "lock-busy"
      ? pruneLockBusy(resolvedSpec, cacheRoot)
      : inputsKeptChanging(resolvedSpec);

  for (;;) {
    const key = cacheKey(
      inputs.entryContent,
      craftVersion(),
      inputs.referencedFiles,
      normalizedOptions,
      resolvedSpec,
      externalNodeModulesDir,
    );
    const outDir = path.join(cacheRoot, key);
    assertUrlSafeFormatOverridePaths(
      normalizedOptions.formatOverrides,
      path.join(outDir, "schemas"),
    );

    if (await exists(path.join(outDir, ".complete"))) {
      const pin = await pinVerifiedCacheEntry({
        cacheName: key,
        cacheRoot,
        checkAlive,
        scope,
      });
      if (pin === "pinned") {
        await linkProjectDependencies(outDir, externalNodeModulesDir);
        return {
          outDir,
          entryContent: inputs.entryContent,
          watchFiles: inputs.watchFiles,
          watchDirs: inputs.watchDirs,
          generatorOptions: normalizedOptions,
        };
      }
      if (pin === "lock-busy") {
        // Every miss must advance the attempt counter, or the loop would spin.
        lastMiss = "lock-busy";
        attempts += 1;
        if (attempts >= MAX_GENERATION_ATTEMPTS) {
          throw exhausted();
        }
        continue;
      }
      // `.complete` vanished while we waited for the lock: another process
      // pruned this revision, so fall through and rebuild it.
    }

    const running = inFlight.get(outDir);
    if (running) {
      // Wait for the shared run, then re-derive the key from a fresh snapshot.
      // The shared run may have retried under a different revision, so its
      // directory cannot be returned without checking it against ours.
      await running;
      lastMiss = "inputs";
      attempts += 1;
      if (attempts >= MAX_GENERATION_ATTEMPTS) {
        throw exhausted();
      }
      inputs =
        options.content !== undefined
          ? await collectSpecInputs(resolvedSpec, initialInputs.entryContent)
          : await collectSpecInputs(resolvedSpec);
      continue;
    }

    attempts += 1;
    const task = generateAndPublish({
      checkAlive,
      generate,
      generatorOptions: normalizedOptions,
      inputContent: options.content,
      inputs,
      key,
      linkedNodeModulesDir: externalNodeModulesDir,
      outDir,
      pruneGraceMs,
      scope,
      specPath: resolvedSpec,
    });
    inFlight.set(outDir, task);
    let outcome: GenerationOutcome;
    try {
      outcome = await task;
    } finally {
      inFlight.delete(outDir);
    }

    if (outcome.published) {
      return {
        outDir,
        entryContent: outcome.inputs.entryContent,
        watchFiles: outcome.inputs.watchFiles,
        watchDirs: outcome.inputs.watchDirs,
        generatorOptions: normalizedOptions,
      };
    }

    lastMiss = outcome.lockBusy ? "lock-busy" : "inputs";
    if (attempts >= MAX_GENERATION_ATTEMPTS) {
      throw exhausted();
    }
    inputs = outcome.inputs;
  }
}

/**
 * Runs the apical-ts pipeline for `specPath` into the cache and returns the
 * directory holding the generated client and schemas.
 */
export async function ensureGenerated(
  specPath: string,
  options: EnsureGeneratedOptions = {},
): Promise<string> {
  const resolvedSpec = path.resolve(specPath);
  const entry =
    options.content !== undefined
      ? parseSpecContent(options.content)
      : undefined;
  const inputs = entry
    ? await collectSpecInputs(resolvedSpec, entry.bytes, entry.document)
    : await collectSpecInputs(resolvedSpec);
  const { outDir } = await ensureGeneratedForInputs(
    resolvedSpec,
    inputs,
    options,
  );
  return outDir;
}

/**
 * Generates (or reuses) the client for `specPath` and returns both the virtual
 * module source and the list of local spec files (entry + `$ref` targets) that
 * bundlers should watch.
 *
 * Non-OpenAPI YAML files (such as `$ref` fragments or app config files matched
 * by a tsconfig `include` glob) are served as raw text immediately without
 * invoking `@apical-ts/craft` or writing a cache directory.
 */
export async function buildVirtualModuleWithDeps(
  specPath: string,
  options: VirtualModuleOptions = {},
): Promise<VirtualModuleResult> {
  const resolvedEntry = path.resolve(specPath);
  const entry =
    options.content !== undefined
      ? parseSpecContent(options.content)
      : await readSpecFile(resolvedEntry);
  assertOpenApiYamlValid(entry);
  if (!documentLooksLikeOpenApi(entry.document)) {
    return {
      code: buildTextModule(entry.content),
      watchFiles: [resolvedEntry],
      watchDirs: [],
    };
  }

  const inputs = await collectSpecInputs(
    resolvedEntry,
    entry.bytes,
    entry.document,
  );
  // Watch data comes from the snapshot the published revision was verified
  // against, not from `inputs`: a retry may have picked up newer files.
  const ensured = await ensureGeneratedForInputs(
    resolvedEntry,
    inputs,
    options,
  );
  const { outDir, watchFiles, watchDirs } = ensured;
  const modules = await producedModules(outDir);
  if (!modules.client && !modules.schemas) {
    return {
      code: buildTextModule(ensured.entryContent.toString("utf8")),
      watchFiles,
      watchDirs,
    };
  }
  return {
    code: await buildFacade(resolvedEntry, outDir, {
      includeClient: modules.client,
      includeRuntime: modules.client,
      includeSchemas: modules.schemas,
      includeRoutes: ensured.generatorOptions.includeRoutes && modules.routes,
      includeServer: ensured.generatorOptions.includeServer && modules.server,
      urlSpecifiers: options.urlSpecifiers === true,
    }),
    watchFiles,
    watchDirs,
  };
}

/**
 * Generates (or reuses) the client for `specPath` and returns the module
 * TypeScript and the bundlers serve for that import.
 *
 * A `.yaml` reachable from an `include` glob becomes a module of its own, so a
 * file holding nothing but `$ref` targets is generated like a spec. apical
 * answers with an empty client, and an empty module stops the project with
 * `TS2306`; serving the raw text keeps split specs compiling.
 */
export async function buildVirtualModule(
  specPath: string,
  options: VirtualModuleOptions = {},
): Promise<string> {
  const { code } = await buildVirtualModuleWithDeps(specPath, options);
  return code;
}
