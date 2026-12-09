import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, type Hash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import {
  normalizeGeneratorOptions,
  type ExtraPropsMode,
  type GeneratorOptions,
  type NormalizedGeneratorOptions,
  type StringFormatOverride,
} from "./options.js";
import { collectSpecInputs, type SpecFileEntry } from "./refs.js";
import { isOpenApiDocument, moduleSpecifier } from "./spec.js";

/**
 * Bumped when the generated layout or the facade changes, so a newer mapper
 * never reuses a cache written by an older one.
 */
const CACHE_FORMAT = 1;

const CACHE_DIR_ENV = "APICAL_CACHE_DIR";

/**
 * Maximum age of a staging directory whose owning PID still appears alive
 * (guards against PID reuse or a hung process).
 */
const STALE_STAGING_MAX_AGE_MS = 10 * 60 * 1000;

const HASH_TEMP_PATTERN =
  /^[a-f0-9]{16}\.(?:staging|orphaned)-(\d+)-(\d+)(?:-[a-f0-9]+)?$/;
const HASH_RECOVER_LOCK_PATTERN = /^[a-f0-9]{16}\.recover-lock$/;
const CACHE_ENTRY_PATTERN = /^[a-f0-9]{16}$/;
const DEFAULT_PRUNE_GRACE_MS = 60_000;
const RECOVER_WAIT_MS = 20;
const RECOVER_MAX_WAIT_ATTEMPTS = 50;

export interface BuildFacadeOptions {
  /** Re-export `client/index.ts` (defaults to `true`). */
  includeClient?: boolean;
  /** Re-export `client/runtime.ts` (defaults to `true`). */
  includeRuntime?: boolean;
  /** Re-export `schemas/index.ts` (defaults to `true`). */
  includeSchemas?: boolean;
}

export interface GenerateInput {
  extraProps?: ExtraPropsMode;
  formatOverrides?: StringFormatOverride[];
  generateClient: boolean;
  input: string;
  output: string;
}

export type GenerateFn = (options: GenerateInput) => Promise<unknown>;

export interface VirtualModuleResult {
  code: string;
  watchFiles: string[];
}

export interface EnsureGeneratedOptions extends GeneratorOptions {
  /** Base directory for resolving relative `cacheDir` and `formatOverrides` paths. */
  baseDir?: string;
  /** Overrides the default `<specDir>/.apical` cache root. */
  cacheDir?: string;
  /** Seam for tests; defaults to the real apical-ts pipeline. */
  generate?: GenerateFn;
  /** Seam for tests; checks whether a PID is still running. */
  isProcessAlive?: (pid: number) => boolean;
  /** Minimum age (ms) before older cache revisions for the same spec/options are pruned. */
  pruneGraceMs?: number;
}

const require = createRequire(import.meta.url);

/** One generation per output directory, shared by every concurrent caller. */
const inFlight = new Map<string, Promise<string>>();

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

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function updateHashWithGeneratorOptions(
  hash: Hash,
  generatorOptions?: NormalizedGeneratorOptions,
): void {
  if (generatorOptions?.extraProps && generatorOptions.extraProps !== "strip") {
    hash.update(`\0extraProps:${generatorOptions.extraProps}`);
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
 * Stable fingerprint of normalized generator options (`extraProps` and
 * `formatOverrides`), used to scope cache pruning to matching option sets.
 */
function optionsFingerprint(
  generatorOptions?: NormalizedGeneratorOptions,
): string {
  const hash = createHash("sha256").update(
    `apical-content-mapper-options:${CACHE_FORMAT}`,
  );
  updateHashWithGeneratorOptions(hash, generatorOptions);
  return hash.digest("hex").slice(0, 16);
}

/**
 * Cache key for one revision of a spec, its transitively referenced local
 * `$ref` files, and normalized generator options. Includes the apical-ts
 * version so an upgrade regenerates instead of serving output from the
 * previous engine.
 */
export function cacheKey(
  content: Buffer | string,
  version: string = craftVersion(),
  referencedFiles: ReadonlyArray<
    Pick<SpecFileEntry, "content" | "relativePath">
  > = [],
  generatorOptions?: NormalizedGeneratorOptions,
): string {
  const hash = createHash("sha256")
    .update(`apical-content-mapper:${CACHE_FORMAT}\0`)
    .update(version)
    .update("\0")
    .update(content);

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

  return hash.digest("hex").slice(0, 16);
}

export function defaultCacheRoot(
  specPath: string,
  baseDir: string = process.cwd(),
): string {
  const override = process.env[CACHE_DIR_ENV];
  return override
    ? path.resolve(baseDir, override)
    : path.join(path.dirname(specPath), ".apical");
}

/**
 * Returns true when `pid` still refers to a live OS process.
 *
 * `EPERM` indicates the process exists under another user; `ESRCH` indicates it
 * has already exited.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isStagingStale(
  entry: string,
  now: number,
  checkAlive: (pid: number) => boolean,
): boolean {
  const match = HASH_TEMP_PATTERN.exec(entry);
  if (!match) {
    return false;
  }
  const pid = Number(match[1]);
  const createdAt = Number(match[2]);
  if (!checkAlive(pid)) {
    return true;
  }
  return now - createdAt >= STALE_STAGING_MAX_AGE_MS;
}

async function isRecoverLockStale(lockDir: string): Promise<boolean> {
  try {
    const info = await stat(lockDir);
    return Date.now() - info.mtimeMs >= STALE_STAGING_MAX_AGE_MS;
  } catch {
    return false;
  }
}

async function removeStaleStaging(
  cacheRoot: string,
  checkAlive: (pid: number) => boolean,
): Promise<void> {
  const now = Date.now();
  for (const entry of await readdir(cacheRoot)) {
    if (HASH_RECOVER_LOCK_PATTERN.test(entry)) {
      const lockDir = path.join(cacheRoot, entry);
      if (await isRecoverLockStale(lockDir)) {
        await rm(lockDir, { recursive: true, force: true });
      }
      continue;
    }
    if (isStagingStale(entry, now, checkAlive)) {
      await rm(path.join(cacheRoot, entry), { recursive: true, force: true });
    }
  }
}

async function replaceIncompleteCache(
  staging: string,
  outDir: string,
): Promise<string | undefined> {
  const completeMarker = path.join(outDir, ".complete");
  if (await exists(completeMarker)) {
    await rm(staging, { recursive: true, force: true });
    return undefined;
  }

  // Move the incomplete directory aside atomically while holding the lock so
  // concurrent processes cannot race on removing or replacing `outDir`.
  // Deleting `orphaned` happens after releasing the lock so waiting callers do
  // not time out during recursive removal of large caches.
  const orphaned = `${outDir}.orphaned-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  let movedAside = false;
  try {
    await rename(outDir, orphaned);
    movedAside = true;
  } catch {
    // Another process may have already removed `outDir`.
  }

  try {
    await rename(staging, outDir);
  } catch (error) {
    if (movedAside) {
      await rm(orphaned, { recursive: true, force: true });
    }
    if (!(await exists(completeMarker))) {
      throw new Error(`Failed to publish generated cache at ${outDir}`, {
        cause: error,
      });
    }
    await rm(staging, { recursive: true, force: true });
    return undefined;
  }

  return movedAside ? orphaned : undefined;
}

async function publishStaging(staging: string, outDir: string): Promise<void> {
  const completeMarker = path.join(outDir, ".complete");
  let lastError: unknown;
  try {
    await rename(staging, outDir);
    return;
  } catch (error) {
    lastError = error;
    // Target already exists: either a concurrent process published it first, or
    // an incomplete directory without `.complete` is sitting at `outDir`.
  }

  if (await exists(completeMarker)) {
    await rm(staging, { recursive: true, force: true });
    return;
  }

  const lockDir = `${outDir}.recover-lock`;
  for (let attempt = 0; attempt < RECOVER_MAX_WAIT_ATTEMPTS; attempt += 1) {
    try {
      await mkdir(lockDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      lastError = error;
      if (await exists(completeMarker)) {
        await rm(staging, { recursive: true, force: true });
        return;
      }
      if (await isRecoverLockStale(lockDir)) {
        await rm(lockDir, { recursive: true, force: true });
        continue;
      }
      await delay(RECOVER_WAIT_MS);
      continue;
    }

    let orphaned: string | undefined;
    try {
      orphaned = await replaceIncompleteCache(staging, outDir);
      return;
    } finally {
      await rm(lockDir, { recursive: true, force: true });
      if (orphaned) {
        await rm(orphaned, { recursive: true, force: true });
      }
    }
  }

  if (await exists(completeMarker)) {
    await rm(staging, { recursive: true, force: true });
    return;
  }

  throw new Error(`Failed to publish generated cache at ${outDir}`, {
    cause: lastError,
  });
}

async function pruneOldCaches(
  cacheRoot: string,
  currentCacheName: string,
  specPath: string,
  optionsKey: string,
  currentCreatedAt: number,
  pruneGraceMs: number,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(cacheRoot);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry === currentCacheName || !CACHE_ENTRY_PATTERN.test(entry)) {
      continue;
    }
    const entryDir = path.join(cacheRoot, entry);
    if (inFlight.has(entryDir)) {
      continue;
    }
    try {
      const markerPath = path.join(entryDir, ".complete");
      const marker = await readFile(markerPath, "utf8");
      const parsed: unknown = JSON.parse(marker);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Reflect.get(parsed, "spec") !== specPath ||
        Reflect.get(parsed, "options") !== optionsKey
      ) {
        continue;
      }
      const rawCreatedAt = Reflect.get(parsed, "createdAt");
      const entryCreatedAt =
        typeof rawCreatedAt === "number" && Number.isFinite(rawCreatedAt)
          ? rawCreatedAt
          : (await stat(markerPath)).mtimeMs;
      if (
        entryCreatedAt <= currentCreatedAt &&
        Date.now() - entryCreatedAt >= pruneGraceMs
      ) {
        await rm(entryDir, { recursive: true, force: true });
      }
    } catch {
      // Leave entries from other specs, older formats, or active runs alone.
    }
  }
}

async function generateInto(
  outDir: string,
  specPath: string,
  generate: GenerateFn,
  checkAlive: (pid: number) => boolean,
  generatorOptions: NormalizedGeneratorOptions | undefined,
  pruneGraceMs: number,
): Promise<string> {
  const cacheRoot = path.dirname(outDir);
  await mkdir(cacheRoot, { recursive: true });
  await removeStaleStaging(cacheRoot, checkAlive);

  if (await exists(path.join(outDir, ".complete"))) {
    return outDir;
  }

  const staging = `${outDir}.staging-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  await rm(staging, { recursive: true, force: true });
  try {
    const generateInput: GenerateInput = {
      generateClient: true,
      input: specPath,
      output: staging,
      ...(generatorOptions?.extraProps !== undefined
        ? { extraProps: generatorOptions.extraProps }
        : {}),
      ...(generatorOptions && generatorOptions.formatOverrides.length > 0
        ? { formatOverrides: generatorOptions.formatOverrides }
        : {}),
    };
    await generate(generateInput);
    const createdAt = Date.now();
    const optionsKey = optionsFingerprint(generatorOptions);
    await writeFile(
      path.join(staging, ".complete"),
      JSON.stringify({ createdAt, options: optionsKey, spec: specPath }),
      "utf8",
    );
    await publishStaging(staging, outDir);
    await pruneOldCaches(
      cacheRoot,
      path.basename(outDir),
      specPath,
      optionsKey,
      createdAt,
      pruneGraceMs,
    );
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  return outDir;
}

async function ensureGeneratedForInputs(
  specPath: string,
  content: Buffer,
  referencedFiles: ReadonlyArray<SpecFileEntry>,
  options: EnsureGeneratedOptions = {},
): Promise<string> {
  const normalizedOptions = normalizeGeneratorOptions(options, options.baseDir);
  const cacheRoot = options.cacheDir
    ? path.resolve(options.baseDir ?? process.cwd(), options.cacheDir)
    : defaultCacheRoot(specPath, options.baseDir);
  const outDir = path.join(
    cacheRoot,
    cacheKey(content, craftVersion(), referencedFiles, normalizedOptions),
  );

  if (await exists(path.join(outDir, ".complete"))) {
    return outDir;
  }

  const running = inFlight.get(outDir);
  if (running) {
    return running;
  }

  const task = generateInto(
    outDir,
    specPath,
    options.generate ?? defaultGenerate,
    options.isProcessAlive ?? isProcessAlive,
    normalizedOptions,
    options.pruneGraceMs ?? DEFAULT_PRUNE_GRACE_MS,
  );
  inFlight.set(outDir, task);
  try {
    return await task;
  } finally {
    inFlight.delete(outDir);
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
  const { entryContent, referencedFiles } =
    await collectSpecInputs(resolvedSpec);
  return ensureGeneratedForInputs(
    resolvedSpec,
    entryContent,
    referencedFiles,
    options,
  );
}

/**
 * The module TypeScript and the bundlers serve for a `.yaml` import.
 *
 * Every line is a plain re-export on purpose. Binding the operations into a
 * ready-made object (`export default configureOperations(...)`) looks friendlier
 * but makes every operation and every zod schema reachable from module scope,
 * which defeats tree-shaking: the same Petstore bundle grows from 9.0 kB to
 * 34.7 kB minified.
 */
export function buildFacade(
  specPath: string,
  outDir: string,
  options: BuildFacadeOptions = {},
): string {
  const {
    includeClient = true,
    includeRuntime = true,
    includeSchemas = true,
  } = options;
  const targets: string[][] = [];
  if (includeClient) {
    targets.push(["client", "index.ts"]);
  }
  if (includeSchemas) {
    targets.push(["schemas", "index.ts"]);
  }
  if (includeRuntime) {
    targets.push(["client", "runtime.ts"]);
  }
  const lines = targets.map((segments) => {
    const specifier = moduleSpecifier(specPath, path.join(outDir, ...segments));
    return `export * from "${specifier}";`;
  });
  return [
    "// Generated by @apical-ts/content-mapper. Do not edit.",
    ...lines,
    "",
  ].join("\n");
}

/** Files apical writes next to the per-operation and per-schema modules. */
const SUPPORT_FILES = new Set(["index.ts", "runtime.ts"]);

async function hasModules(directory: string): Promise<boolean> {
  try {
    const entries = await readdir(directory);
    return entries.some((entry) => !SUPPORT_FILES.has(entry));
  } catch {
    return false;
  }
}

async function producedModules(
  outDir: string,
): Promise<{ client: boolean; schemas: boolean }> {
  const [client, schemas] = await Promise.all([
    hasModules(path.join(outDir, "client")),
    hasModules(path.join(outDir, "schemas")),
  ]);
  return { client, schemas };
}

/** Module served for a `.yaml` that no client was generated from. */
function buildTextModule(text: string): string {
  return `export default ${JSON.stringify(text)};\n`;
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
  options: EnsureGeneratedOptions = {},
): Promise<VirtualModuleResult> {
  const resolvedEntry = path.resolve(specPath);
  const entryBuffer = await readFile(resolvedEntry);
  const entryText = entryBuffer.toString("utf8");
  if (!isOpenApiDocument(entryText)) {
    return {
      code: buildTextModule(entryText),
      watchFiles: [resolvedEntry],
    };
  }

  const { entryContent, referencedFiles, watchFiles } = await collectSpecInputs(
    resolvedEntry,
    entryBuffer,
  );
  const outDir = await ensureGeneratedForInputs(
    resolvedEntry,
    entryContent,
    referencedFiles,
    options,
  );
  const modules = await producedModules(outDir);
  if (!modules.client && !modules.schemas) {
    return {
      code: buildTextModule(entryText),
      watchFiles,
    };
  }
  return {
    code: buildFacade(resolvedEntry, outDir, {
      includeClient: modules.client,
      includeRuntime: modules.client,
      includeSchemas: modules.schemas,
    }),
    watchFiles,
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
  options: EnsureGeneratedOptions = {},
): Promise<string> {
  const { code } = await buildVirtualModuleWithDeps(specPath, options);
  return code;
}
