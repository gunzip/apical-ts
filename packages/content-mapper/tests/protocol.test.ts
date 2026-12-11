import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  GENERATION_FAILED_CODE,
  INVALID_OPTION_CODE,
  createProtocolHandler,
} from "../src/protocol.js";

const FACADE = 'export * from "../.apical/cache/client/index.ts";\n';

const encode = (input: unknown) => JSON.stringify(input);

const open = (handler: ReturnType<typeof createProtocolHandler>) =>
  handler.handleMessage(
    encode({
      jsonrpc: "2.0",
      id: 1,
      method: "openProject",
      params: { projectHandle: "p1" },
    }),
  );

describe("createProtocolHandler", () => {
  it("reports the diagnostic source it uses", async () => {
    const handler = createProtocolHandler({ buildModule: async () => FACADE });

    const response = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { positionEncodings: ["utf-8", "utf-16"] },
      }),
    );

    expect(response?.result).toEqual({
      diagnosticSource: "apical",
      positionEncoding: "utf-8",
    });
  });

  it("falls back to utf-16 when the client does not offer utf-8", async () => {
    const handler = createProtocolHandler({ buildModule: async () => FACADE });

    const response = await handler.handleMessage(
      encode({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    );

    expect(response?.result).toEqual({
      diagnosticSource: "apical",
      positionEncoding: "utf-16",
    });
  });

  it("returns a .ts module for a spec import", async () => {
    const buildModule = vi.fn(async () => FACADE);
    const handler = createProtocolHandler({ buildModule });
    await open(handler);

    const response = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "/app/petstore.yaml", projectHandle: "p1" },
      }),
    );

    expect(buildModule).toHaveBeenCalledWith("/app/petstore.yaml");
    expect(response?.result).toEqual({ extension: ".ts", text: FACADE });
  });

  it("refuses to transform a project it never opened", async () => {
    const handler = createProtocolHandler({ buildModule: async () => FACADE });

    const response = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "/app/petstore.yaml", projectHandle: "unknown" },
      }),
    );

    expect(response?.error?.code).toBe(-32603);
    expect(response?.error?.message).toContain("Project has not been opened");
  });

  it("turns a generation failure into a diagnostic instead of throwing", async () => {
    const handler = createProtocolHandler({
      buildModule: async () => {
        throw new Error("boom");
      },
    });
    await open(handler);

    const response = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "/app/petstore.yaml", projectHandle: "p1" },
      }),
    );

    const result = response?.result as {
      diagnostics: { code: number; messageText: string }[];
      text: string;
    };
    expect(result.diagnostics[0]?.code).toBe(GENERATION_FAILED_CODE);
    expect(result.diagnostics[0]?.messageText).toContain("boom");
    expect(result.text).toContain("apicalGenerationFailed");
  });

  it("rejects unknown methods", async () => {
    const handler = createProtocolHandler({ buildModule: async () => FACADE });

    const response = await handler.handleMessage(
      encode({ jsonrpc: "2.0", id: 1, method: "hover" }),
    );

    expect(response?.error?.code).toBe(-32601);
  });

  it("answers a notification with nothing", async () => {
    const handler = createProtocolHandler({ buildModule: async () => FACADE });

    const response = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        method: "closeProject",
        params: { projectHandle: "p1" },
      }),
    );

    expect(response).toBeUndefined();
  });

  it("reports malformed JSON and invalid requests", async () => {
    const handler = createProtocolHandler({ buildModule: async () => FACADE });

    expect((await handler.handleMessage("{oops"))?.error?.code).toBe(-32700);
    expect((await handler.handleMessage('{"method":1}'))?.error?.code).toBe(
      -32600,
    );
  });

  it("closes a project so later transforms are rejected", async () => {
    const handler = createProtocolHandler({ buildModule: async () => FACADE });
    await open(handler);
    const closed = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 3,
        method: "closeProject",
        params: { projectHandle: "p1" },
      }),
    );

    expect(closed?.result).toBeNull();

    const response = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 4,
        method: "transform",
        params: { fileName: "/app/petstore.yaml", projectHandle: "p1" },
      }),
    );

    expect(response?.error?.code).toBe(-32603);
  });

  it("forwards baseDir from configFileName even when options are omitted", async () => {
    const buildModule = vi.fn(async () => FACADE);
    const handler = createProtocolHandler({ buildModule });

    const opened = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 1,
        method: "openProject",
        params: {
          configFileName: "/repo/tsconfig.json",
          projectHandle: "p1",
        },
      }),
    );

    expect(opened?.result).toEqual({});

    await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "./specs/petstore.yaml", projectHandle: "p1" },
      }),
    );

    expect(buildModule).toHaveBeenCalledWith(
      path.resolve("/repo", "./specs/petstore.yaml"),
      { baseDir: "/repo" },
    );
  });

  it("parses tsconfig contentMappers options on openProject and forwards them on transform", async () => {
    const buildModule = vi.fn(async () => FACADE);
    const handler = createProtocolHandler({ buildModule });

    const opened = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 1,
        method: "openProject",
        params: {
          configFileName: "/repo/tsconfig.json",
          options: {
            cacheDir: "./.cache/apical",
            extraProps: "strict",
            formatOverrides: {
              "tax-code": "./src/TaxCode.ts#TaxCode",
            },
            includeRoutes: true,
            includeServer: true,
          },
          projectHandle: "p1",
        },
      }),
    );

    expect(opened?.error).toBeUndefined();

    await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "/repo/petstore.yaml", projectHandle: "p1" },
      }),
    );

    expect(buildModule).toHaveBeenCalledWith("/repo/petstore.yaml", {
      baseDir: "/repo",
      cacheDir: path.resolve("/repo", "./.cache/apical"),
      extraProps: "strict",
      includeRoutes: true,
      includeServer: true,
      formatOverrides: [
        {
          format: "tax-code",
          import: {
            kind: "path",
            path: path.resolve("/repo", "./src/TaxCode.ts"),
          },
          importName: "TaxCode",
        },
      ],
    });
  });

  it("uses an explicit baseDir before resolving tsconfig paths", async () => {
    const buildModule = vi.fn(async () => FACADE);
    const handler = createProtocolHandler({ buildModule });

    const opened = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 1,
        method: "openProject",
        params: {
          configFileName: "/repo/tsconfig.json",
          options: {
            baseDir: "./packages/api",
            cacheDir: "./.cache",
            formatOverrides: { tax: "./schemas/TaxCode.ts" },
          },
          projectHandle: "p1",
        },
      }),
    );

    expect(opened?.result).toEqual({});
    await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "/repo/petstore.yaml", projectHandle: "p1" },
      }),
    );

    expect(buildModule).toHaveBeenCalledWith("/repo/petstore.yaml", {
      baseDir: "/repo/packages/api",
      cacheDir: "/repo/packages/api/.cache",
      formatOverrides: [
        {
          format: "tax",
          import: {
            kind: "path",
            path: "/repo/packages/api/schemas/TaxCode.ts",
          },
          importName: "TaxCode",
        },
      ],
    });
  });

  it("diagnoses invalid explicit baseDir and keeps the project base", async () => {
    const handler = createProtocolHandler({
      buildModule: async () => FACADE,
    });
    const opened = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 1,
        method: "openProject",
        params: {
          configFileName: "/repo/tsconfig.json",
          options: { baseDir: " " },
          projectHandle: "p1",
        },
      }),
    );

    expect(opened?.result).toEqual({
      optionDiagnostics: [
        {
          code: INVALID_OPTION_CODE,
          messageText: expect.stringContaining("baseDir"),
          path: ["baseDir"],
        },
      ],
    });
  });

  it("reports invalid tsconfig contentMappers options as optionDiagnostics", async () => {
    const buildModule = vi.fn(async () => FACADE);
    const handler = createProtocolHandler({ buildModule });

    const response = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 1,
        method: "openProject",
        params: {
          configFileName: "/repo/tsconfig.json",
          options: {
            cacheDir: "  ",
            extraProps: "invalid",
            formatOverrides: { "tax-code": "./TaxCode.ts#123bad" },
            includeRoutes: "yes",
            includeServer: 1,
          },
          projectHandle: "p1",
        },
      }),
    );

    expect(response?.error).toBeUndefined();
    expect(response?.result).toEqual({
      optionDiagnostics: [
        {
          code: INVALID_OPTION_CODE,
          messageText: expect.stringContaining("cacheDir"),
          path: ["cacheDir"],
        },
        {
          code: INVALID_OPTION_CODE,
          messageText: expect.stringContaining("Invalid extraProps"),
          path: ["extraProps"],
        },
        {
          code: INVALID_OPTION_CODE,
          messageText: expect.stringContaining("Invalid export name"),
          path: ["formatOverrides", "tax-code"],
        },
        {
          code: INVALID_OPTION_CODE,
          messageText: expect.stringContaining("includeRoutes"),
          path: ["includeRoutes"],
        },
        {
          code: INVALID_OPTION_CODE,
          messageText: expect.stringContaining("includeServer"),
          path: ["includeServer"],
        },
      ],
    });

    // Project stays open with baseDir preserved so transforms can proceed.
    await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "/repo/petstore.yaml", projectHandle: "p1" },
      }),
    );
    expect(buildModule).toHaveBeenCalledWith("/repo/petstore.yaml", {
      baseDir: "/repo",
    });

    const nonObjectResponse = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 3,
        method: "openProject",
        params: {
          options: ["not-an-object"],
          projectHandle: "p2",
        },
      }),
    );
    expect(nonObjectResponse?.result).toEqual({
      optionDiagnostics: [
        {
          code: INVALID_OPTION_CODE,
          messageText: expect.stringContaining("expected an object"),
          path: [],
        },
      ],
    });
  });

  it("reports unknown tsconfig contentMappers option keys while keeping valid options", async () => {
    const buildModule = vi.fn(async () => FACADE);
    const handler = createProtocolHandler({ buildModule });

    const opened = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 1,
        method: "openProject",
        params: {
          configFileName: "/repo/tsconfig.json",
          options: {
            extraProp: "strict",
            extraProps: "loose",
          },
          projectHandle: "p1",
        },
      }),
    );

    expect(opened?.error).toBeUndefined();
    expect(opened?.result).toEqual({
      optionDiagnostics: [
        {
          code: INVALID_OPTION_CODE,
          messageText: expect.stringContaining("Unknown content mapper option"),
          path: ["extraProp"],
        },
      ],
    });

    await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "/repo/petstore.yaml", projectHandle: "p1" },
      }),
    );

    expect(buildModule).toHaveBeenCalledWith("/repo/petstore.yaml", {
      baseDir: "/repo",
      extraProps: "loose",
    });
  });

  it("clears projects and notifies on exit without requiring stdin EOF", async () => {
    const onExit = vi.fn();
    const handler = createProtocolHandler({
      buildModule: async () => FACADE,
      onExit,
    });
    await open(handler);

    const exitResponse = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        method: "exit",
      }),
    );

    expect(exitResponse).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);

    const transformAfterExit = await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: { fileName: "/app/petstore.yaml", projectHandle: "p1" },
      }),
    );
    expect(transformAfterExit?.error?.code).toBe(-32603);
    expect(transformAfterExit?.error?.message).toContain(
      "Project has not been opened",
    );
  });

  it("forwards params.content to buildModule with and without project options", async () => {
    const buildModule = vi.fn(async () => FACADE);
    const handler = createProtocolHandler({ buildModule });
    await open(handler);

    await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 2,
        method: "transform",
        params: {
          content: "openapi: 3.0.4\ninfo:\n  title: Unsaved\n",
          fileName: "/app/petstore.yaml",
          projectHandle: "p1",
        },
      }),
    );

    expect(buildModule).toHaveBeenLastCalledWith("/app/petstore.yaml", {
      content: "openapi: 3.0.4\ninfo:\n  title: Unsaved\n",
    });

    await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 3,
        method: "openProject",
        params: {
          configFileName: "/repo/tsconfig.json",
          options: { extraProps: "strict" },
          projectHandle: "p2",
        },
      }),
    );

    await handler.handleMessage(
      encode({
        jsonrpc: "2.0",
        id: 4,
        method: "transform",
        params: {
          content: "openapi: 3.0.4\ninfo:\n  title: Merged\n",
          fileName: "petstore.yaml",
          projectHandle: "p2",
        },
      }),
    );

    expect(buildModule).toHaveBeenLastCalledWith("/repo/petstore.yaml", {
      baseDir: "/repo",
      content: "openapi: 3.0.4\ninfo:\n  title: Merged\n",
      extraProps: "strict",
    });
  });
});
