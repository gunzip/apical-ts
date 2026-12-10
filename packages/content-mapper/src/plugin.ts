import { stat } from "node:fs/promises";
import path from "node:path";

import {
  buildVirtualModuleWithDeps,
  withStdoutSuppressed,
  type EnsureGeneratedOptions,
} from "./generator.js";
import type {
  ExtraPropsMode,
  FormatOverridesInput,
  GeneratorOptions,
  StringFormatOverride,
} from "./options.js";
import {
  isOpenApiFile,
  isRelativeOrAbsolutePath,
  isSpecId,
  matchesSpecFilter,
  resolveSpecPath,
  SPEC_EXTENSION_PATTERN,
  type PathMatcher,
  type SpecFilter,
} from "./spec.js";

const NAMESPACE = "apical-oas";

export type {
  ExtraPropsMode,
  FormatOverridesInput,
  GeneratorOptions,
  PathMatcher,
  SpecFilter,
  StringFormatOverride,
};

export interface PluginOptions extends SpecFilter, GeneratorOptions {
  /** Base directory for resolving relative `cacheDir` and `formatOverrides` paths. */
  baseDir?: string;
  /** Overrides the default `<specDir>/.apical` cache root. */
  cacheDir?: string;
}

function toEnsureGeneratedOptions(
  options: PluginOptions,
): EnsureGeneratedOptions {
  return {
    ...(options.baseDir !== undefined ? { baseDir: options.baseDir } : {}),
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    ...(options.extraProps !== undefined
      ? { extraProps: options.extraProps }
      : {}),
    ...(options.formatOverrides !== undefined
      ? { formatOverrides: options.formatOverrides }
      : {}),
    ...(options.includeRoutes !== undefined
      ? { includeRoutes: options.includeRoutes }
      : {}),
    ...(options.includeServer !== undefined
      ? { includeServer: options.includeServer }
      : {}),
  };
}

/** Minimal structural types, so the package needs neither esbuild nor vite. */

interface EsbuildResolveArgs {
  importer: string;
  path: string;
  resolveDir: string;
  /** Query string esbuild split off the path, e.g. `?raw` for `"./spec.yaml?raw"`. */
  suffix?: string;
}

interface EsbuildResolveOptions {
  filter: RegExp;
  namespace?: string;
}

interface EsbuildLoadArgs {
  namespace: string;
  path: string;
  /** Query string esbuild split off the path, e.g. `?raw` for `"./spec.yaml?raw"`. */
  suffix?: string;
}

interface EsbuildLoadOptions {
  filter: RegExp;
  namespace?: string;
}

type EsbuildCallback<Args> = (args: Args) => unknown;

export interface EsbuildPluginLike {
  name: string;
  setup(build: {
    onLoad(
      options: EsbuildLoadOptions,
      callback: EsbuildCallback<EsbuildLoadArgs>,
    ): void;
    onResolve(
      options: EsbuildResolveOptions,
      callback: EsbuildCallback<EsbuildResolveArgs>,
    ): void;
  }): void;
}

interface RollupResolved {
  id: string;
  moduleSideEffects: boolean;
}

export interface RollupPluginLike {
  enforce: "pre";
  load(
    this: unknown,
    id: string,
  ): Promise<{ code: string; map: null; moduleSideEffects: boolean } | null>;
  name: string;
  resolveId(source: string, importer?: string): Promise<RollupResolved | null>;
}

function getWatchFileHook(
  context: unknown,
): ((filePath: string) => void) | undefined {
  if (
    typeof context === "object" &&
    context !== null &&
    "addWatchFile" in context &&
    typeof (context as { addWatchFile?: unknown }).addWatchFile === "function"
  ) {
    return (
      context as { addWatchFile: (filePath: string) => void }
    ).addWatchFile.bind(context);
  }
  return undefined;
}

/**
 * The generator reports `watchDirs` separately, but older revisions folded
 * directories into `watchFiles`. Accept both shapes so the plugin works either
 * way.
 */
type VirtualModuleBuild = Awaited<
  ReturnType<typeof buildVirtualModuleWithDeps>
> & { watchDirs?: string[] };

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    // Vanished between collection and stat: keep watching it as a file.
    return false;
  }
}

/**
 * esbuild only re-runs a `load` hook for paths in `watchFiles`; a directory
 * belongs in `watchDirs` so that creating a new entry inside it (for example a
 * previously missing `$ref` target) invalidates the build.
 */
async function partitionWatchPaths(
  watchFiles: readonly string[],
  watchDirs: readonly string[],
): Promise<{ watchDirs: string[]; watchFiles: string[] }> {
  const directories: string[] = [];
  const files: string[] = [];
  const seen = new Set<string>();
  const addDirectory = (directory: string) => {
    if (!seen.has(directory)) {
      seen.add(directory);
      directories.push(directory);
    }
  };

  for (const directory of watchDirs) {
    addDirectory(directory);
  }
  for (const candidate of watchFiles) {
    if (await isDirectory(candidate)) {
      addDirectory(candidate);
    } else {
      files.push(candidate);
    }
  }

  return { watchDirs: directories, watchFiles: files };
}

/** Every path worth watching, in collection order, without duplicates. */
function uniqueWatchPaths(
  watchFiles: readonly string[],
  watchDirs: readonly string[],
): string[] {
  return [...new Set([...watchFiles, ...watchDirs])];
}

async function loadOpenApiModule(
  specPath: string,
  options: PluginOptions,
): Promise<{
  contents: string;
  loader: "ts";
  resolveDir: string;
  watchDirs: string[];
  watchFiles: string[];
}> {
  const build: VirtualModuleBuild = await withStdoutSuppressed(() =>
    buildVirtualModuleWithDeps(specPath, toEnsureGeneratedOptions(options)),
  );
  const { watchDirs, watchFiles } = await partitionWatchPaths(
    build.watchFiles,
    build.watchDirs ?? [],
  );
  return {
    contents: build.code,
    loader: "ts" as const,
    resolveDir: path.dirname(specPath),
    watchDirs,
    watchFiles,
  };
}

/**
 * esbuild and tsup (`tsup.config.ts` → `esbuildPlugins: [apicalOas()]`).
 *
 * Non-OpenAPI `.yaml`/`.yml` files (and files excluded by `options`) are left
 * untouched so other plugins or esbuild's default resolution can handle them.
 * Imports carrying a query suffix (`./spec.yaml?raw`) are also left alone: the
 * user asked for the raw file, not the generated client.
 */
export function apicalOas(options: PluginOptions = {}): EsbuildPluginLike {
  return {
    name: "apical-oas",
    setup(build) {
      build.onResolve({ filter: SPEC_EXTENSION_PATTERN }, async (args) => {
        // esbuild moves `?raw` / `?url` out of `args.path` and into
        // `args.suffix`, so `isSpecId` alone cannot see the query.
        if (args.suffix || !isSpecId(args.path)) {
          return;
        }
        // Let bare package specifiers, aliases, and `#` subpath imports pass
        // through to esbuild's default resolver and handle them via the `"file"`
        // onLoad hook once resolved.
        if (args.importer && !isRelativeOrAbsolutePath(args.path)) {
          return;
        }
        const resolved = args.resolveDir
          ? resolveSpecPath(args.path, undefined, args.resolveDir)
          : resolveSpecPath(args.path, args.importer);
        if (
          !matchesSpecFilter(resolved, options) ||
          !(await isOpenApiFile(resolved))
        ) {
          return;
        }
        return {
          namespace: NAMESPACE,
          path: resolved,
        };
      });

      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, (args) =>
        loadOpenApiModule(args.path, options),
      );

      // Handle specs resolved into the default `"file"` namespace (e.g. via
      // `tsconfig.json` `paths` aliases or another resolver plugin).
      build.onLoad(
        { filter: SPEC_EXTENSION_PATTERN, namespace: "file" },
        async (args) => {
          if (
            args.suffix ||
            !isSpecId(args.path) ||
            !matchesSpecFilter(args.path, options) ||
            !(await isOpenApiFile(args.path))
          ) {
            return;
          }
          return loadOpenApiModule(args.path, options);
        },
      );
    },
  };
}

/**
 * Vite and Rollup. `moduleSideEffects: false` is what lets the bundler drop the
 * operations and schemas the application never calls.
 *
 * The plugin serves TypeScript, not JavaScript: the facade re-exports the
 * generated `<cacheDir>/<hash>/**\/*.ts` files, which contain interfaces and
 * type-only imports. Vite transforms them automatically. A standalone Rollup
 * build MUST add a TypeScript transform whose `include` also matches the spec
 * ids, for example `rollup-plugin-esbuild` with
 * `include: ["**\/*.yaml", "**\/.apical/**\/*.ts"]` and
 * `loaders: { ".yaml": "ts" }`. `@rollup/plugin-typescript` cannot do it: it
 * compiles files from disk in its own `load` hook, so it never sees the module
 * this plugin returns. See the "Rollup" section in the README.
 *
 * Rollup specifiers are literal paths, so they are not percent-encoded. Node's
 * module hook resolves specifiers as URLs instead and passes
 * `urlSpecifiers: true` to the generator.
 *
 * Non-OpenAPI `.yaml`/`.yml` files (and files excluded by `options`) return
 * `null` so other YAML plugins can still process them.
 */
export function apicalOasRollup(options: PluginOptions = {}): RollupPluginLike {
  return {
    enforce: "pre",
    async load(this: unknown, id) {
      if (
        !isSpecId(id) ||
        !matchesSpecFilter(id, options) ||
        !(await isOpenApiFile(id))
      ) {
        return null;
      }
      const build: VirtualModuleBuild = await withStdoutSuppressed(() =>
        buildVirtualModuleWithDeps(id, toEnsureGeneratedOptions(options)),
      );
      const addWatchFile = getWatchFileHook(this);
      if (addWatchFile) {
        const resolvedFile = path.resolve(id);
        // Rollup accepts directories here, so files and directories share one
        // deduplicated list.
        for (const dep of uniqueWatchPaths(
          build.watchFiles,
          build.watchDirs ?? [],
        )) {
          if (dep !== resolvedFile) {
            addWatchFile(dep);
          }
        }
      }
      return { code: build.code, map: null, moduleSideEffects: false };
    },
    name: "apical-oas",
    async resolveId(source, importer) {
      if (!isSpecId(source)) {
        return null;
      }
      // Leave bare package specifiers, aliases, and `#` subpath imports to the
      // bundler resolver so `load(id)` handles the resolved file path.
      if (importer && !isRelativeOrAbsolutePath(source)) {
        return null;
      }
      const resolved = resolveSpecPath(source, importer);
      if (
        !matchesSpecFilter(resolved, options) ||
        !(await isOpenApiFile(resolved))
      ) {
        return null;
      }
      return {
        id: resolved,
        moduleSideEffects: false,
      };
    },
  };
}
