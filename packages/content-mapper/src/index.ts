import { register } from "node:module";

import type { HookOptions } from "./hook.js";

export {
  buildVirtualModule,
  buildVirtualModuleWithDeps,
  ensureGenerated,
  type EnsureGeneratedOptions,
  type VirtualModuleOptions,
  type VirtualModuleResult,
} from "./generator.js";

export { type HookOptions } from "./hook.js";

export {
  OptionValidationError,
  type ExtraPropsMode,
  type FormatOverridesInput,
  type GeneratorOptions,
  type StringFormatOverride,
  type StringFormatOverrideImport,
} from "./options.js";

export {
  apicalOas,
  apicalOasRollup,
  type EsbuildPluginLike,
  type PluginOptions,
  type RollupPluginLike,
} from "./plugin.js";

export { type PathMatcher, type SpecFilter } from "./spec.js";

export {
  loadTsconfigMapperOptions,
  type TsconfigMapperOptions,
} from "./tsconfig.js";

/**
 * Registers the Node OpenAPI loader hook with optional generator configuration
 * (`extraProps`, `formatOverrides`, `cacheDir`).
 */
export function registerHook(options?: HookOptions): void {
  if (options) {
    register("./hook.js", import.meta.url, {
      data: { baseDir: process.cwd(), ...options },
    });
  } else {
    register("./hook.js", import.meta.url);
  }
}
