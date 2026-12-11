import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { generate } from "../src/generate.js";

describe("generate inputContent", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "craft-input-content-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(workDir, { force: true, recursive: true });
  });

  it("uses inputContent instead of reading the on-disk spec", async () => {
    const specPath = path.join(workDir, "petstore.yaml");
    const outDir = path.join(workDir, "out");

    await writeFile(
      specPath,
      [
        "openapi: 3.0.4",
        "info:",
        "  title: DiskSpec",
        "  version: 1.0.0",
        "paths:",
        "  /disk-op:",
        "    get:",
        "      operationId: diskOperation",
        "      responses:",
        '        "200":',
        "          description: ok",
      ].join("\n"),
      "utf8",
    );

    const inMemorySpec = [
      "openapi: 3.0.4",
      "info:",
      "  title: MemorySpec",
      "  version: 1.0.0",
      "paths:",
      "  /memory-op:",
      "    get:",
      "      operationId: memoryOperation",
      "      responses:",
      '        "200":',
      "          description: ok",
    ].join("\n");

    await generate({
      generateClient: true,
      input: specPath,
      inputContent: inMemorySpec,
      output: outDir,
    });

    const clientIndex = await readFile(
      path.join(outDir, "client/index.ts"),
      "utf8",
    );
    expect(clientIndex).toContain("memoryOperation");
    expect(clientIndex).not.toContain("diskOperation");
  });

  it("resolves relative external $ref targets against input when inputContent differs from disk", async () => {
    const schemasDir = path.join(workDir, "schemas");
    await mkdir(schemasDir, { recursive: true });

    await writeFile(
      path.join(schemasDir, "pet.yaml"),
      [
        "components:",
        "  schemas:",
        "    Pet:",
        "      type: object",
        "      required:",
        "        - id",
        "      properties:",
        "        id:",
        "          type: string",
      ].join("\n"),
      "utf8",
    );

    const specPath = path.join(workDir, "api.yaml");
    const outDir = path.join(workDir, "out-refs");

    await writeFile(
      specPath,
      [
        "openapi: 3.0.4",
        "info:",
        "  title: DiskRefs",
        "  version: 1.0.0",
        "paths: {}",
      ].join("\n"),
      "utf8",
    );

    const inMemorySpec = [
      "openapi: 3.0.4",
      "info:",
      "  title: MemoryRefs",
      "  version: 1.0.0",
      "paths:",
      "  /pets:",
      "    get:",
      "      operationId: listPets",
      "      responses:",
      '        "200":',
      "          description: ok",
      "          content:",
      "            application/json:",
      "              schema:",
      '                $ref: "./schemas/pet.yaml#/components/schemas/Pet"',
    ].join("\n");

    await generate({
      generateClient: true,
      input: specPath,
      inputContent: inMemorySpec,
      output: outDir,
    });

    const clientIndex = await readFile(
      path.join(outDir, "client/index.ts"),
      "utf8",
    );
    expect(clientIndex).toContain("listPets");
    const responseSchema = await readFile(
      path.join(outDir, "schemas/ListPets200Response.ts"),
      "utf8",
    );
    expect(responseSchema).toContain('"id": z.string()');
  });
});
