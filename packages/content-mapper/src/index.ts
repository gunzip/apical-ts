export {
  buildFacade,
  buildVirtualModule,
  buildVirtualModuleWithDeps,
  cacheKey,
  craftVersion,
  defaultCacheRoot,
  ensureGenerated,
  isProcessAlive,
  withStdoutSuppressed,
  type BuildFacadeOptions,
  type EnsureGeneratedOptions,
  type GenerateFn,
  type GenerateInput,
  type VirtualModuleResult,
} from "./generator.js";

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
  parseRequest,
  type Diagnostic,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ProtocolHandler,
  type TransformResult,
} from "./protocol.js";
