import path from "node:path";

import { buildVirtualModule } from "./generator.js";
import { isSpecId, resolveSpecPath, SPEC_EXTENSION_PATTERN } from "./spec.js";

const NAMESPACE = "apical-oas";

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
    id: string,
  ): Promise<{ code: string; map: null; moduleSideEffects: boolean } | null>;
  name: string;
  resolveId(source: string, importer?: string): Promise<RollupResolved | null>;
}

/**
 * esbuild and tsup (`tsup.config.ts` → `esbuildPlugins: [apicalOas()]`).
 *
 * The generated files sit next to the spec, so the virtual module is loaded
 * with `resolveDir` pointing at the spec's directory.
 */
export function apicalOas(): EsbuildPluginLike {
  return {
    name: "apical-oas",
    setup(build) {
      build.onResolve({ filter: SPEC_EXTENSION_PATTERN }, (args) => {
        if (!isSpecId(args.path)) {
          return;
        }
        return {
          namespace: NAMESPACE,
          path: resolveSpecPath(args.path, args.importer, args.resolveDir),
        };
      });

      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, async (args) => {
        const contents = await buildVirtualModule(args.path);
        return {
          contents,
          loader: "ts" as const,
          resolveDir: path.dirname(args.path),
          watchFiles: [args.path],
        };
      });
    },
  };
}

/**
 * Vite and Rollup. `moduleSideEffects: false` is what lets the bundler drop the
 * operations and schemas the application never calls.
 */
export function apicalOasRollup(): RollupPluginLike {
  return {
    async load(id) {
      const [file] = id.split("?");
      if (!file || !isSpecId(file)) {
        return null;
      }
      const code = await buildVirtualModule(file);
      return { code, map: null, moduleSideEffects: false };
    },
    enforce: "pre",
    name: "apical-oas",
    async resolveId(source, importer) {
      if (!isSpecId(source)) {
        return null;
      }
      return {
        id: resolveSpecPath(source, importer),
        moduleSideEffects: false,
      };
    },
  };
}
