import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  hasExternalRefPointers,
  parseOpenAPI,
  parseOpenAPIDocument,
} from "../src/core-generator/parser.js";

describe("OpenAPI parser", () => {
  beforeAll(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("parses internal-only documents without flagging external refs", async () => {
    const specPath = fileURLToPath(
      new URL("./fixtures/internal-refs.yaml", import.meta.url),
    );

    const parsed = await parseOpenAPIDocument(specPath);
    expect(hasExternalRefPointers(parsed)).toBe(false);

    const openApiDoc = await parseOpenAPI(specPath);
    expect(openApiDoc.openapi).toBe("3.1.0");

    const userSchema = openApiDoc.components?.schemas?.User;
    expect(userSchema).toBeDefined();
    if (!userSchema || "$ref" in userSchema) {
      expect.fail("Expected User to be emitted as a schema object");
    }

    expect(userSchema.properties?.address).toEqual({
      $ref: "#/components/schemas/Address",
    });
    expect(userSchema.properties?.name).toMatchObject({
      type: ["string", "null"],
    });
  });

  it("detects external ref pointers before bundling", async () => {
    const specPath = fileURLToPath(
      new URL("./fixtures/external-root.yaml", import.meta.url),
    );

    const parsed = await parseOpenAPIDocument(specPath);
    expect(hasExternalRefPointers(parsed)).toBe(true);
  });

  it("parses supplied in-memory content instead of reading filePath from disk", async () => {
    const nonExistentYamlPath = fileURLToPath(
      new URL("./fixtures/does-not-exist-in-memory.yaml", import.meta.url),
    );
    const inMemoryYaml = [
      "openapi: 3.1.0",
      "info:",
      "  title: InMemory",
      "  version: 1.0.0",
      "paths: {}",
    ].join("\n");

    const parsedYaml = await parseOpenAPIDocument(
      nonExistentYamlPath,
      inMemoryYaml,
    );
    expect(parsedYaml).toMatchObject({
      info: { title: "InMemory", version: "1.0.0" },
      openapi: "3.1.0",
    });

    const onDiskPath = fileURLToPath(
      new URL("./fixtures/internal-refs.yaml", import.meta.url),
    );
    const overriddenYaml = [
      "openapi: 3.0.4",
      "info:",
      "  title: OverriddenTitle",
      "  version: 2.0.0",
      "paths: {}",
    ].join("\n");

    const parsedOverride = await parseOpenAPIDocument(
      onDiskPath,
      overriddenYaml,
    );
    expect(parsedOverride).toMatchObject({
      info: { title: "OverriddenTitle", version: "2.0.0" },
      openapi: "3.0.4",
    });

    const nonExistentJsonPath = fileURLToPath(
      new URL("./fixtures/does-not-exist-in-memory.json", import.meta.url),
    );
    const parsedJson = await parseOpenAPIDocument(
      nonExistentJsonPath,
      JSON.stringify({
        info: { title: "JsonInMemory", version: "1.0.0" },
        openapi: "3.1.0",
        paths: {},
      }),
    );
    expect(parsedJson).toMatchObject({
      info: { title: "JsonInMemory", version: "1.0.0" },
      openapi: "3.1.0",
    });
  });
});
