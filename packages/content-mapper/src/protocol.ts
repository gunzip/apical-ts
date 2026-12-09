import path from "node:path";

import {
  buildVirtualModule,
  withStdoutSuppressed,
  type EnsureGeneratedOptions,
} from "./generator.js";
import { normalizeGeneratorOptions, type GeneratorOptions } from "./options.js";

/** Diagnostic code reported when apical-ts cannot generate a client. */
export const GENERATION_FAILED_CODE = 5200;

/** Source used by the generated diagnostic, unrelated to any real extension. */
const DIAGNOSTIC_SOURCE = "apical";

const FALLBACK_TEXT = [
  "declare const apicalGenerationFailed: never;",
  "export default apicalGenerationFailed;",
  "",
].join("\n");

export interface Diagnostic {
  code?: number;
  length: number;
  messageText: string;
  start: number;
}

export interface TransformResult {
  diagnostics?: Diagnostic[];
  extension: string;
  text: string;
}

export interface JsonRpcRequest {
  id?: number | string;
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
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
}

export interface ProtocolHandler {
  handleMessage(raw: string): Promise<JsonRpcResponse | undefined>;
}

type ParsedRequest = { error: JsonRpcResponse } | { request: JsonRpcRequest };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseRequest(raw: string): ParsedRequest {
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
): string {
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
  return process.cwd();
}

function parseProjectOptions(
  params: Record<string, unknown> | undefined,
): EnsureGeneratedOptions | undefined {
  const rawOptions = params?.["options"];
  if (rawOptions === undefined) {
    return undefined;
  }
  if (!isObject(rawOptions) || Array.isArray(rawOptions)) {
    throw new Error("Invalid content mapper options: expected an object");
  }

  const baseDir = resolveProjectBaseDir(params);
  const rawCacheDir = rawOptions["cacheDir"];
  let cacheDir: string | undefined;
  if (rawCacheDir !== undefined) {
    if (typeof rawCacheDir !== "string" || !rawCacheDir.trim()) {
      throw new Error(
        "Invalid content mapper option: cacheDir must be a non-empty string",
      );
    }
    cacheDir = path.resolve(baseDir, rawCacheDir.trim());
  }

  const normalized = normalizeGeneratorOptions(
    {
      extraProps: rawOptions["extraProps"] as GeneratorOptions["extraProps"],
      formatOverrides: rawOptions[
        "formatOverrides"
      ] as GeneratorOptions["formatOverrides"],
    },
    baseDir,
  );

  if (
    cacheDir === undefined &&
    normalized.extraProps === undefined &&
    normalized.formatOverrides.length === 0
  ) {
    return undefined;
  }

  return {
    baseDir,
    ...(cacheDir !== undefined ? { cacheDir } : {}),
    ...(normalized.extraProps !== undefined
      ? { extraProps: normalized.extraProps }
      : {}),
    ...(normalized.formatOverrides.length > 0
      ? { formatOverrides: normalized.formatOverrides }
      : {}),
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
      : path.resolve(process.cwd(), fileName);

    try {
      const text = await withStdoutSuppressed(() =>
        projectOptions
          ? buildModule(specPath, projectOptions)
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
          projects.set(projectHandle, parseProjectOptions(request.params));
          return respond({});
        }
        case "closeProject": {
          projects.delete(stringParam(request.params, "projectHandle"));
          return respond({});
        }
        case "transform": {
          return respond(await transform(request.params));
        }
        case "shutdown": {
          projects.clear();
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
