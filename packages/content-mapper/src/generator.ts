import { createHash } from "node:crypto";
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

import { moduleSpecifier } from "./spec.js";

/**
 * Bumped when the generated layout or the facade changes, so a newer mapper
 * never reuses a cache written by an older one.
 */
const CACHE_FORMAT = 1;

const CACHE_DIR_ENV = "APICAL_CACHE_DIR";

export interface GenerateInput {
  generateClient: boolean;
  input: string;
  output: string;
}

export type GenerateFn = (options: GenerateInput) => Promise<unknown>;

export interface EnsureGeneratedOptions {
  /** Overrides the default `<specDir>/.apical` cache root. */
  cacheDir?: string;
  /** Seam for tests; defaults to the real apical-ts pipeline. */
  generate?: GenerateFn;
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
 * Cache key for one revision of a spec. Includes the apical-ts version so an
 * upgrade regenerates instead of serving output from the previous engine.
 */
export function cacheKey(
  content: Buffer | string,
  version: string = craftVersion(),
): string {
  return createHash("sha256")
    .update(`apical-content-mapper:${CACHE_FORMAT}\0`)
    .update(version)
    .update("\0")
    .update(content)
    .digest("hex")
    .slice(0, 16);
}

export function defaultCacheRoot(specPath: string): string {
  const override = process.env[CACHE_DIR_ENV];
  return override
    ? path.resolve(override)
    : path.join(path.dirname(specPath), ".apical");
}

async function removeStaleStaging(
  cacheRoot: string,
  cacheName: string,
): Promise<void> {
  for (const entry of await readdir(cacheRoot)) {
    if (entry.startsWith(`${cacheName}.staging-`)) {
      await rm(path.join(cacheRoot, entry), { recursive: true, force: true });
    }
  }
}

async function generateInto(
  outDir: string,
  specPath: string,
  generate: GenerateFn,
): Promise<string> {
  const cacheRoot = path.dirname(outDir);
  await mkdir(cacheRoot, { recursive: true });
  await removeStaleStaging(cacheRoot, path.basename(outDir));

  // A directory without the completion marker is a half-written leftover from
  // an interrupted run; nobody can be using it.
  if (await exists(outDir)) {
    await rm(outDir, { recursive: true, force: true });
  }

  const staging = `${outDir}.staging-${process.pid}-${Date.now()}`;
  await rm(staging, { recursive: true, force: true });
  try {
    await generate({ generateClient: true, input: specPath, output: staging });
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  await writeFile(path.join(staging, ".complete"), "", "utf8");
  try {
    await rename(staging, outDir);
  } catch {
    // A concurrent process published the same revision first.
    await rm(staging, { recursive: true, force: true });
  }
  return outDir;
}

/**
 * Runs the apical-ts pipeline for `specPath` into the cache and returns the
 * directory holding the generated client and schemas.
 */
export async function ensureGenerated(
  specPath: string,
  options: EnsureGeneratedOptions = {},
): Promise<string> {
  const cacheRoot = options.cacheDir ?? defaultCacheRoot(specPath);
  const content = await readFile(specPath);
  const outDir = path.join(cacheRoot, cacheKey(content));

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
  );
  inFlight.set(outDir, task);
  try {
    return await task;
  } finally {
    inFlight.delete(outDir);
  }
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
  const outDir = await ensureGenerated(specPath, options);
  if (!(await producedModules(outDir))) {
    return buildTextModule(await readFile(specPath, "utf8"));
  }
  return buildFacade(specPath, outDir);
}
