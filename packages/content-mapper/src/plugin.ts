import path from "node:path";

import { buildVirtualModuleWithDeps } from "./generator.js";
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

export type { PathMatcher, SpecFilter };

export interface PluginOptions extends SpecFilter {
  /** Overrides the default `<specDir>/.apical` cache root. */
  cacheDir?: string;
}

/** Minimal structural types, so the package needs neither esbuild nor vite. */

interface EsbuildResolveArgs {
  importer: string;
  path: string;
  resolveDir: string;
}

interface EsbuildResolveOptions {
  filter: RegExp;
  namespace?: string;
}

interface EsbuildLoadArgs {
  namespace: string;
  path: string;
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
 * esbuild and tsup (`tsup.config.ts` → `esbuildPlugins: [apicalOas()]`).
 *
 * Non-OpenAPI `.yaml`/`.yml` files (and files excluded by `options`) are left
 * untouched so other plugins or esbuild's default resolution can handle them.
 */
export function apicalOas(options: PluginOptions = {}): EsbuildPluginLike {
  return {
    name: "apical-oas",
    setup(build) {
      build.onResolve({ filter: SPEC_EXTENSION_PATTERN }, async (args) => {
        if (!isSpecId(args.path)) {
          return;
        }
        const resolved = resolveSpecPath(
          args.path,
          args.importer,
          args.resolveDir,
        );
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

      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, async (args) => {
        const { code, watchFiles } = await buildVirtualModuleWithDeps(
          args.path,
          { cacheDir: options.cacheDir },
        );
        return {
          contents: code,
          loader: "ts" as const,
          resolveDir: path.dirname(args.path),
          watchFiles,
        };
      });
    },
  };
}

/**
 * Vite and Rollup. `moduleSideEffects: false` is what lets the bundler drop the
 * operations and schemas the application never calls.
 *
 * Non-OpenAPI `.yaml`/`.yml` files (and files excluded by `options`) return
 * `null` so other YAML plugins can still process them.
 */
export function apicalOasRollup(options: PluginOptions = {}): RollupPluginLike {
  return {
    enforce: "pre",
    async load(this: unknown, id) {
      const [file] = id.split("?");
      if (
        !file ||
        !isSpecId(file) ||
        !matchesSpecFilter(file, options) ||
        !(await isOpenApiFile(file))
      ) {
        return null;
      }
      const { code, watchFiles } = await buildVirtualModuleWithDeps(file, {
        cacheDir: options.cacheDir,
      });
      const addWatchFile = getWatchFileHook(this);
      if (addWatchFile) {
        const resolvedFile = path.resolve(file);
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
