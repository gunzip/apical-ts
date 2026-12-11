import path from "node:path";

import {
  buildVirtualModule,
  withStdoutSuppressed,
  type EnsureGeneratedOptions,
} from "./generator.js";
import {
  normalizeGeneratorOptions,
  OptionValidationError,
  type ExtraPropsMode,
  type GeneratorOptions,
  type StringFormatOverride,
} from "./options.js";

/** Diagnostic code reported when apical-ts cannot generate a client. */
export const GENERATION_FAILED_CODE = 5200;

/** Diagnostic code reported when `tsconfig.json` `contentMappers[].options` is invalid. */
export const INVALID_OPTION_CODE = 5201;

/** Source used by the generated diagnostic, unrelated to any real extension. */
const DIAGNOSTIC_SOURCE = "apical";

const FALLBACK_TEXT = [
  "declare const apicalGenerationFailed: never;",
  "export default apicalGenerationFailed;",
  "",
].join("\n");

interface Diagnostic {
  code?: number;
  length: number;
  messageText: string;
  start: number;
}

interface OptionDiagnostic {
  code: number;
  messageText: string;
  path: Array<string | number>;
}

interface TransformResult {
  diagnostics?: Diagnostic[];
  extension: string;
  text: string;
}

interface JsonRpcRequest {
  id?: number | string;
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  error?: { code: number; message: string };
  id: number | string | null;
  jsonrpc: "2.0";
  result?: unknown;
}

export interface ProtocolOptions {
  /** Seam for tests; the real mapper generates through apical-ts. */
  buildModule?: (
    specPath: string,
    options?: EnsureGeneratedOptions,
  ) => Promise<string>;
  /** Invoked when the client sends an `exit` request or notification. */
  onExit?: () => void;
}

export interface ProtocolHandler {
  handleMessage(raw: string): Promise<JsonRpcResponse | undefined>;
}

type ParsedRequest = { error: JsonRpcResponse } | { request: JsonRpcRequest };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseRequest(raw: string): ParsedRequest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {
      error: {
        error: { code: -32700, message: "Parse error" },
        id: null,
        jsonrpc: "2.0",
      },
    };
  }

  if (
    !isObject(value) ||
    value.jsonrpc !== "2.0" ||
    typeof value.method !== "string" ||
    (value.id !== undefined &&
      typeof value.id !== "string" &&
      typeof value.id !== "number")
  ) {
    return {
      error: {
        error: { code: -32600, message: "Invalid request" },
        id: null,
        jsonrpc: "2.0",
      },
    };
  }

  return { request: value as unknown as JsonRpcRequest };
}

function stringParam(
  params: Record<string, unknown> | undefined,
  name: string,
): string {
  const value = params?.[name];
  if (typeof value !== "string") {
    throw new Error(`Missing string parameter: ${name}`);
  }
  return value;
}

function resolveProjectBaseDir(
  params: Record<string, unknown> | undefined,
): string | undefined {
  const configFile =
    typeof params?.["configFileName"] === "string"
      ? params["configFileName"]
      : typeof params?.["configFilePath"] === "string"
        ? params["configFilePath"]
        : undefined;
  if (configFile) {
    return path.dirname(configFile);
  }
  const currentDir = params?.["currentDirectory"];
  if (typeof currentDir === "string" && currentDir) {
    return currentDir;
  }
  return undefined;
}

function toOptionDiagnostic(
  error: unknown,
  fallbackPath: Array<string | number>,
): OptionDiagnostic {
  return {
    code: INVALID_OPTION_CODE,
    messageText: error instanceof Error ? error.message : String(error),
    path: error instanceof OptionValidationError ? error.path : fallbackPath,
  };
}

const KNOWN_PROJECT_OPTIONS = new Set([
  "baseDir",
  "cacheDir",
  "extraProps",
  "formatOverrides",
  "includeRoutes",
  "includeServer",
]);

function parseProjectOptions(params: Record<string, unknown> | undefined): {
  diagnostics: OptionDiagnostic[];
  options?: EnsureGeneratedOptions;
} {
  let baseDir = resolveProjectBaseDir(params);
  const rawOptions = params?.["options"];
  if (rawOptions === undefined) {
    return {
      diagnostics: [],
      ...(baseDir !== undefined ? { options: { baseDir } } : {}),
    };
  }
  if (!isObject(rawOptions) || Array.isArray(rawOptions)) {
    return {
      diagnostics: [
        {
          code: INVALID_OPTION_CODE,
          messageText: "Invalid content mapper options: expected an object",
          path: [],
        },
      ],
      ...(baseDir !== undefined ? { options: { baseDir } } : {}),
    };
  }

  const diagnostics: OptionDiagnostic[] = [];

  for (const key of Object.keys(rawOptions)) {
    if (!KNOWN_PROJECT_OPTIONS.has(key)) {
      diagnostics.push({
        code: INVALID_OPTION_CODE,
        messageText: `Unknown content mapper option "${key}". Supported options: baseDir, cacheDir, extraProps, formatOverrides, includeRoutes, includeServer.`,
        path: [key],
      });
    }
  }

  const rawBaseDir = rawOptions["baseDir"];
  if (rawBaseDir !== undefined) {
    if (typeof rawBaseDir !== "string" || !rawBaseDir.trim()) {
      diagnostics.push({
        code: INVALID_OPTION_CODE,
        messageText:
          "Invalid content mapper option: baseDir must be a non-empty string",
        path: ["baseDir"],
      });
    } else {
      baseDir = path.resolve(baseDir ?? process.cwd(), rawBaseDir.trim());
    }
  }
  const effectiveBaseDir = baseDir ?? process.cwd();

  const rawCacheDir = rawOptions["cacheDir"];
  let cacheDir: string | undefined;
  if (rawCacheDir !== undefined) {
    if (typeof rawCacheDir !== "string" || !rawCacheDir.trim()) {
      diagnostics.push({
        code: INVALID_OPTION_CODE,
        messageText:
          "Invalid content mapper option: cacheDir must be a non-empty string",
        path: ["cacheDir"],
      });
    } else {
      cacheDir = path.resolve(effectiveBaseDir, rawCacheDir.trim());
    }
  }

  let extraProps: ExtraPropsMode | undefined;
  if (rawOptions["extraProps"] !== undefined) {
    try {
      extraProps = normalizeGeneratorOptions(
        {
          extraProps: rawOptions[
            "extraProps"
          ] as GeneratorOptions["extraProps"],
        },
        effectiveBaseDir,
      ).extraProps;
    } catch (error) {
      diagnostics.push(toOptionDiagnostic(error, ["extraProps"]));
    }
  }

  let formatOverrides: StringFormatOverride[] = [];
  if (rawOptions["formatOverrides"] !== undefined) {
    try {
      formatOverrides = normalizeGeneratorOptions(
        {
          formatOverrides: rawOptions[
            "formatOverrides"
          ] as GeneratorOptions["formatOverrides"],
        },
        effectiveBaseDir,
      ).formatOverrides;
    } catch (error) {
      diagnostics.push(toOptionDiagnostic(error, ["formatOverrides"]));
    }
  }

  let includeRoutes: boolean | undefined;
  if (rawOptions["includeRoutes"] !== undefined) {
    try {
      includeRoutes = normalizeGeneratorOptions(
        {
          includeRoutes: rawOptions[
            "includeRoutes"
          ] as GeneratorOptions["includeRoutes"],
        },
        effectiveBaseDir,
      ).includeRoutes;
    } catch (error) {
      diagnostics.push(toOptionDiagnostic(error, ["includeRoutes"]));
    }
  }

  let includeServer: boolean | undefined;
  if (rawOptions["includeServer"] !== undefined) {
    try {
      includeServer = normalizeGeneratorOptions(
        {
          includeServer: rawOptions[
            "includeServer"
          ] as GeneratorOptions["includeServer"],
        },
        effectiveBaseDir,
      ).includeServer;
    } catch (error) {
      diagnostics.push(toOptionDiagnostic(error, ["includeServer"]));
    }
  }

  const parsed: EnsureGeneratedOptions = {
    ...(baseDir !== undefined ? { baseDir } : {}),
    ...(cacheDir !== undefined ? { cacheDir } : {}),
    ...(extraProps !== undefined ? { extraProps } : {}),
    ...(formatOverrides.length > 0 ? { formatOverrides } : {}),
    ...(includeRoutes === true ? { includeRoutes: true } : {}),
    ...(includeServer === true ? { includeServer: true } : {}),
  };

  return {
    diagnostics,
    ...(Object.keys(parsed).length > 0 ? { options: parsed } : {}),
  };
}

/**
 * Server side of the TypeScript content-mapper protocol: one stdio channel,
 * one transform per `.yaml` import.
 */
export function createProtocolHandler(
  options: ProtocolOptions = {},
): ProtocolHandler {
  const buildModule = options.buildModule ?? buildVirtualModule;
  const projects = new Map<string, EnsureGeneratedOptions | undefined>();
  let positionEncoding = "utf-16";

  async function transform(
    params: Record<string, unknown> | undefined,
  ): Promise<TransformResult> {
    const projectHandle = stringParam(params, "projectHandle");
    if (!projects.has(projectHandle)) {
      throw new Error(`Project has not been opened: ${projectHandle}`);
    }
    const projectOptions = projects.get(projectHandle);

    const fileName = stringParam(params, "fileName");
    const specPath = path.isAbsolute(fileName)
      ? fileName
      : path.resolve(projectOptions?.baseDir ?? process.cwd(), fileName);
    const content =
      typeof params?.["content"] === "string" ? params["content"] : undefined;
    const callOptions: EnsureGeneratedOptions | undefined =
      content !== undefined ? { ...projectOptions, content } : projectOptions;

    try {
      const text = await withStdoutSuppressed(() =>
        callOptions
          ? buildModule(specPath, callOptions)
          : buildModule(specPath),
      );
      return { extension: ".ts", text };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        diagnostics: [
          {
            code: GENERATION_FAILED_CODE,
            length: 0,
            messageText: `apical-ts could not generate a client for this spec: ${message}`,
            start: 0,
          },
        ],
        extension: ".ts",
        text: FALLBACK_TEXT,
      };
    }
  }

  async function handle(
    request: JsonRpcRequest,
  ): Promise<JsonRpcResponse | undefined> {
    const respond = (result: unknown): JsonRpcResponse | undefined =>
      request.id === undefined
        ? undefined
        : { id: request.id, jsonrpc: "2.0", result };

    const fail = (code: number, message: string): JsonRpcResponse | undefined =>
      request.id === undefined
        ? undefined
        : { error: { code, message }, id: request.id, jsonrpc: "2.0" };

    try {
      switch (request.method) {
        case "initialize": {
          const offered = request.params?.positionEncodings;
          const encodings = Array.isArray(offered) ? offered : [];
          if (encodings.includes("utf-8")) {
            positionEncoding = "utf-8";
          } else if (typeof encodings[0] === "string") {
            positionEncoding = encodings[0];
          }
          return respond({
            diagnosticSource: DIAGNOSTIC_SOURCE,
            positionEncoding,
          });
        }
        case "openProject": {
          const projectHandle = stringParam(request.params, "projectHandle");
          const { diagnostics, options: projectOptions } = parseProjectOptions(
            request.params,
          );
          projects.set(projectHandle, projectOptions);
          return respond(
            diagnostics.length > 0 ? { optionDiagnostics: diagnostics } : {},
          );
        }
        case "closeProject": {
          projects.delete(stringParam(request.params, "projectHandle"));
          return respond(null);
        }
        case "transform": {
          return respond(await transform(request.params));
        }
        case "shutdown": {
          projects.clear();
          return respond(null);
        }
        case "exit": {
          projects.clear();
          options.onExit?.();
          return respond(null);
        }
        default:
          return fail(-32601, `Method not found: ${request.method}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(-32603, message);
    }
  }

  return {
    async handleMessage(raw: string) {
      const parsed = parseRequest(raw);
      if ("error" in parsed) {
        return parsed.error;
      }
      return handle(parsed.request);
    },
  };
}
