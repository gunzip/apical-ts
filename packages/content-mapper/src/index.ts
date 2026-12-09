import { register } from "node:module";

import type { HookOptions } from "./hook.js";

export {
  buildFacade,
  buildVirtualModule,
  buildVirtualModuleWithDeps,
  cacheKey,
  craftVersion,
  defaultCacheRoot,
  ensureGenerated,
  isProcessAlive,
  optionsFingerprint,
  withStdoutSuppressed,
  type BuildFacadeOptions,
  type EnsureGeneratedOptions,
  type GenerateFn,
  type GenerateInput,
  type VirtualModuleResult,
} from "./generator.js";

export { type HookOptions } from "./hook.js";

export { encodeMessage, takeFrame, type Frame } from "./framing.js";

export {
  collectSpecInputs,
  extractExternalRefs,
  type SpecFileEntry,
  type SpecInputs,
} from "./refs.js";

export {
  isOpenApiDocument,
  isOpenApiFile,
  isSpecId,
  matchesSpecFilter,
  moduleSpecifier,
  resolveSpecPath,
  type PathMatcher,
  type SpecFilter,
} from "./spec.js";

export {
  normalizeGeneratorOptions,
  OptionValidationError,
  type ExtraPropsMode,
  type FormatOverridesInput,
  type GeneratorOptions,
  type NormalizedGeneratorOptions,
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

export {
  createProtocolHandler,
  GENERATION_FAILED_CODE,
  INVALID_OPTION_CODE,
  parseRequest,
  type Diagnostic,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type OptionDiagnostic,
  type ProtocolHandler,
  type TransformResult,
} from "./protocol.js";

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
