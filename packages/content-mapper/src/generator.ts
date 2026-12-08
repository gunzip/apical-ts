import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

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

const STAGING_DIR_PATTERN = /\.staging-(\d+)-(\d+)(?:-[a-f0-9]+)?$/;

export interface GenerateInput {
  generateClient: boolean;
  input: string;
  output: string;
}

export type GenerateFn = (options: GenerateInput) => Promise<unknown>;

export interface VirtualModuleResult {
  code: string;
  watchFiles: string[];
}

export interface EnsureGeneratedOptions {
  /** Overrides the default `<specDir>/.apical` cache root. */
  cacheDir?: string;
  /** Seam for tests; defaults to the real apical-ts pipeline. */
  generate?: GenerateFn;
  /** Seam for tests; checks whether a PID is still running. */
  isProcessAlive?: (pid: number) => boolean;
}

const require = createRequire(import.meta.url);

/** One generation per output directory, shared by every concurrent caller. */
const inFlight = new Map<string, Promise<string>>();

let suppressing = 0;
let originalWrite: typeof process.stdout.write | undefined;

/**
 * apical-ts reports progress on stdout. Inside a stdio JSON-RPC channel that
 * would corrupt the framing, so generation runs with stdout pointing at stderr.
 *
 * The counter keeps concurrent generations (a bundler loading several specs at
 * once) from restoring the stream out of order.
 */
export async function withStdoutSuppressed<T>(
  fn: () => Promise<T>,
): Promise<T> {
  if (suppressing === 0) {
    originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
      (process.stderr.write as (...args: unknown[]) => boolean)(
        chunk,
        ...rest,
      )) as typeof process.stdout.write;
  }
  suppressing += 1;
  try {
    return await fn();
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

/**
 * Cache key for one revision of a spec and its transitively referenced local
 * `$ref` files. Includes the apical-ts version so an upgrade regenerates
 * instead of serving output from the previous engine.
 */
export function cacheKey(
  content: Buffer | string,
  version: string = craftVersion(),
  referencedFiles: ReadonlyArray<
    Pick<SpecFileEntry, "content" | "relativePath">
  > = [],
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

  return hash.digest("hex").slice(0, 16);
}

export function defaultCacheRoot(specPath: string): string {
  const override = process.env[CACHE_DIR_ENV];
  return override
    ? path.resolve(override)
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
  const match = STAGING_DIR_PATTERN.exec(entry);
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

async function removeStaleStaging(
  cacheRoot: string,
  cacheName: string,
  checkAlive: (pid: number) => boolean,
): Promise<void> {
  const prefix = `${cacheName}.staging-`;
  const now = Date.now();
  for (const entry of await readdir(cacheRoot)) {
    if (!entry.startsWith(prefix)) {
      continue;
    }
    if (isStagingStale(entry, now, checkAlive)) {
      await rm(path.join(cacheRoot, entry), { recursive: true, force: true });
    }
  }
}

async function publishStaging(staging: string, outDir: string): Promise<void> {
  const completeMarker = path.join(outDir, ".complete");
  try {
    await rename(staging, outDir);
    return;
  } catch {
    // Target already exists: either a concurrent process published it first, or
    // an incomplete directory without `.complete` is sitting at `outDir`.
  }

  if (await exists(completeMarker)) {
    await rm(staging, { recursive: true, force: true });
    return;
  }

  // Move the incomplete directory aside atomically rather than deleting `outDir`
  // in place, so we can never remove a cache another process just completed.
  const orphaned = `${outDir}.orphaned-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    await rename(outDir, orphaned);
  } catch {
    // Another process may have already replaced or removed `outDir`.
  }

  if (await exists(path.join(orphaned, ".complete"))) {
    try {
      await rename(orphaned, outDir);
      await rm(staging, { recursive: true, force: true });
      return;
    } catch {
      await rm(orphaned, { recursive: true, force: true });
    }
  } else {
    await rm(orphaned, { recursive: true, force: true });
  }

  try {
    await rename(staging, outDir);
  } catch {
    await rm(staging, { recursive: true, force: true });
    if (!(await exists(completeMarker))) {
      throw new Error(`Failed to publish generated cache at ${outDir}`);
    }
  }
}

async function generateInto(
  outDir: string,
  specPath: string,
  generate: GenerateFn,
  checkAlive: (pid: number) => boolean,
): Promise<string> {
  const cacheRoot = path.dirname(outDir);
  await mkdir(cacheRoot, { recursive: true });
  await removeStaleStaging(cacheRoot, path.basename(outDir), checkAlive);

  if (await exists(path.join(outDir, ".complete"))) {
    return outDir;
  }

  const staging = `${outDir}.staging-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  await rm(staging, { recursive: true, force: true });
  try {
    await generate({ generateClient: true, input: specPath, output: staging });
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  await writeFile(path.join(staging, ".complete"), "", "utf8");
  await publishStaging(staging, outDir);
  return outDir;
}

async function ensureGeneratedForInputs(
  specPath: string,
  content: Buffer,
  referencedFiles: ReadonlyArray<SpecFileEntry>,
  options: EnsureGeneratedOptions = {},
): Promise<string> {
  const cacheRoot = options.cacheDir ?? defaultCacheRoot(specPath);
  const outDir = path.join(
    cacheRoot,
    cacheKey(content, craftVersion(), referencedFiles),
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
  const { entryContent, referencedFiles } = await collectSpecInputs(specPath);
  return ensureGeneratedForInputs(
    specPath,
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
 * which defeats tree-shaking: the same Petstore bundle grows from 9.8 kB to
 * 34.7 kB minified.
 */
export function buildFacade(specPath: string, outDir: string): string {
  const targets = [
    ["client", "index.ts"],
    ["schemas", "index.ts"],
    ["client", "runtime.ts"],
  ];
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

async function producedModules(outDir: string): Promise<boolean> {
  const [client, schemas] = await Promise.all([
    hasModules(path.join(outDir, "client")),
    hasModules(path.join(outDir, "schemas")),
  ]);
  return client || schemas;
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
    specPath,
    entryContent,
    referencedFiles,
    options,
  );
  if (!(await producedModules(outDir))) {
    return {
      code: buildTextModule(entryText),
      watchFiles,
    };
  }
  return {
    code: buildFacade(specPath, outDir),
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
