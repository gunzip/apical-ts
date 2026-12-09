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

async function loadOpenApiModule(
  specPath: string,
  options: PluginOptions,
): Promise<{
  contents: string;
  loader: "ts";
  resolveDir: string;
  watchFiles: string[];
}> {
  const { code, watchFiles } = await withStdoutSuppressed(() =>
    buildVirtualModuleWithDeps(specPath, toEnsureGeneratedOptions(options)),
  );
  return {
    contents: code,
    loader: "ts" as const,
    resolveDir: path.dirname(specPath),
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
      const { code, watchFiles } = await withStdoutSuppressed(() =>
        buildVirtualModuleWithDeps(id, toEnsureGeneratedOptions(options)),
      );
      const addWatchFile = getWatchFileHook(this);
      if (addWatchFile) {
        const resolvedFile = path.resolve(id);
        for (const dep of watchFiles) {
          if (dep !== resolvedFile) {
            addWatchFile(dep);
          }
        }
      }
      return { code, map: null, moduleSideEffects: false };
    },
    name: "apical-oas",
    async resolveId(source, importer) {
      if (!isSpecId(source)) {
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
