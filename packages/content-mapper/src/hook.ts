import { fileURLToPath } from "node:url";

import { buildVirtualModule } from "./generator.js";
import { isSpecId } from "./spec.js";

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

/**
 * Node module hooks: a `.yaml` import becomes the generated TypeScript facade,
 * which Node then type-strips like any other TypeScript file.
 *
 * Enable it with `node --import @apical-ts/content-mapper/register app.ts`.
 */
export async function resolve(
  specifier: string,
  context: ResolveContext,
  nextResolve: NextResolve,
): Promise<ResolvedModule> {
  if (isSpecId(specifier) && context.parentURL?.startsWith("file:")) {
    return {
      format: "module",
      shortCircuit: true,
      url: new URL(specifier, context.parentURL).href,
    };
  }
  return nextResolve(specifier, context);
}

export async function load(
  url: string,
  context: unknown,
  nextLoad: NextLoad,
): Promise<LoadedModule> {
  if (url.startsWith("file:") && isSpecId(new URL(url).pathname)) {
    const source = await buildVirtualModule(fileURLToPath(url));
    return { format: "module", shortCircuit: true, source };
  }
  return nextLoad(url, context);
}
