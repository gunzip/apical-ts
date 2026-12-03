export {
  buildFacade,
  buildVirtualModule,
  cacheKey,
  craftVersion,
  defaultCacheRoot,
  ensureGenerated,
  withStdoutSuppressed,
  type EnsureGeneratedOptions,
  type GenerateFn,
  type GenerateInput,
} from "./generator.js";

export { encodeMessage, takeFrame, type Frame } from "./framing.js";

export { isSpecId, moduleSpecifier, resolveSpecPath } from "./spec.js";

export {
  apicalOas,
  apicalOasRollup,
  type EsbuildPluginLike,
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
