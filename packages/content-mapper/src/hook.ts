import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildVirtualModule, withStdoutSuppressed } from "./generator.js";
import type { GeneratorOptions } from "./options.js";
import { isOpenApiFile, isRelativeOrAbsolutePath, isSpecId } from "./spec.js";
import { mergeWithTsconfigOptions } from "./tsconfig.js";

export interface HookOptions extends GeneratorOptions {
  /** Base directory for resolving relative `cacheDir` and `formatOverrides` paths. */
  baseDir?: string;
  /** Overrides the default `<specDir>/.apical` cache root. */
  cacheDir?: string;
  /** Minimum age (ms) before older cache revisions for the same spec/options are pruned. */
  pruneGraceMs?: number;
  /**
   * Path to a `tsconfig.json` whose `contentMappers[].options` are inherited
   * automatically, or `false` to disable `tsconfig.json` lookup.
   */
  tsconfig?: string | false;
}

interface ResolveContext {
  parentURL?: string;
}

interface ResolvedModule {
  format?: string;
  shortCircuit?: boolean;
  url: string;
}

type NextResolve = (
  specifier: string,
  context: ResolveContext,
) => Promise<ResolvedModule>;

interface LoadedModule {
  format?: string;
  source?: string | ArrayBuffer | Uint8Array;
  shortCircuit?: boolean;
}

type NextLoad = (url: string, context: unknown) => Promise<LoadedModule>;

let hookOptions: HookOptions | undefined;

/** Configures generator options when registering the hook programmatically. */
export function initialize(data?: HookOptions): void {
  hookOptions = data;
}

/**
 * Node module hooks: an OpenAPI `.yaml`/`.yml` import becomes the generated
 * TypeScript facade, which Node then type-strips like any other TypeScript
 * file. Non-OpenAPI YAML files are passed through to downstream loaders.
 *
 * Enable it with `node --import @apical-ts/content-mapper/register app.ts`.
 */
export async function resolve(
  specifier: string,
  context: ResolveContext,
  nextResolve: NextResolve,
): Promise<ResolvedModule> {
  if (
    isSpecId(specifier) &&
    context.parentURL?.startsWith("file:") &&
    (isRelativeOrAbsolutePath(specifier) || specifier.startsWith("file:"))
  ) {
    let resolved: URL;
    try {
      resolved = path.isAbsolute(specifier)
        ? pathToFileURL(specifier)
        : new URL(specifier, context.parentURL);
    } catch {
      return nextResolve(specifier, context);
    }
    if (
      resolved.protocol === "file:" &&
      (await isOpenApiFile(fileURLToPath(resolved)))
    ) {
      return {
        format: "module",
        shortCircuit: true,
        url: resolved.href,
      };
    }
  }
  return nextResolve(specifier, context);
}

export async function load(
  url: string,
  context: unknown,
  nextLoad: NextLoad,
): Promise<LoadedModule> {
  if (url.startsWith("file:")) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return nextLoad(url, context);
    }
    if (!parsed.search && !parsed.hash && isSpecId(parsed.pathname)) {
      const filePath = fileURLToPath(parsed);
      if (await isOpenApiFile(filePath)) {
        const effectiveOptions = mergeWithTsconfigOptions(hookOptions ?? {});
        const source = await withStdoutSuppressed(() =>
          buildVirtualModule(filePath, {
            ...effectiveOptions,
            // Node resolves specifiers as URLs, so path segments in the
            // generated imports must be percent-encoded.
            urlSpecifiers: true,
          }),
        );
        return { format: "module", shortCircuit: true, source };
      }
    }
  }
  return nextLoad(url, context);
}
