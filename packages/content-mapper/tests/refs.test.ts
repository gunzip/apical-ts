import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { collectSpecInputs, extractExternalRefs } from "../src/refs.js";

const temporaryDirectories: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "content-mapper-refs-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("extractExternalRefs", () => {
  it("extracts block, quoted, flow and multiline YAML $refs", () => {
    const yaml = [
      "openapi: 3.0.4",
      "paths:",
      "  /a:",
      "    $ref: ./paths/a.yaml # inline comment",
      "  /b:",
      "    '$ref': './paths/b.yaml#/get'",
      "  /c:",
      '    "$ref": "./paths/c.yaml#/paths/~1c"',
      "  /d:",
      "    schema: { $ref: './schemas/d.yaml#/D', nullable: true }",
      "  /e:",
      "    $ref:",
      "      ./schemas/e.yaml#/E",
      "  /local:",
      '    $ref: "#/components/schemas/Local"',
      "  /remote:",
      '    $ref: "https://example.com/remote.yaml#/Remote"',
    ].join("\n");

    expect(extractExternalRefs(yaml, "/app/api/openapi.yaml")).toEqual([
      "/app/api/paths/a.yaml",
      "/app/api/paths/b.yaml",
      "/app/api/paths/c.yaml",
      "/app/api/schemas/d.yaml",
      "/app/api/schemas/e.yaml",
    ]);
  });

  it("ignores comments and block scalars", () => {
    const yaml = [
      "openapi: 3.0.4",
      "# $ref: ./commented.yaml",
      "info:",
      "  description: |",
      "    Example usage:",
      "    $ref: ./inside-block-scalar.yaml",
      "paths:",
      "  /real:",
      "    $ref: ./real.yaml",
    ].join("\n");

    expect(extractExternalRefs(yaml, "/app/openapi.yaml")).toEqual([
      "/app/real.yaml",
    ]);
  });

  it("extracts external $refs from JSON documents and deduplicates", () => {
    const json = JSON.stringify({
      components: {
        schemas: {
          A: { $ref: "./shared.json#/A" },
          B: { $ref: "./shared.json#/B" },
          Local: { $ref: "#/components/schemas/A" },
          Remote: { $ref: "http://example.com/x.json" },
        },
      },
    });

    expect(extractExternalRefs(json, "/app/openapi.json")).toEqual([
      "/app/shared.json",
    ]);
  });

  it("handles file:// URLs and percent-encoded paths", () => {
    const fileUrl = pathToFileURL("/app/schemas/pet model.yaml").href;
    const yaml = [
      "paths:",
      `  /a: { $ref: "${fileUrl}#/Pet" }`,
      '  /b: { $ref: "./my%20schema.yaml#/Item" }',
    ].join("\n");

    expect(extractExternalRefs(yaml, "/app/openapi.yaml")).toEqual([
      "/app/schemas/pet model.yaml",
      "/app/my schema.yaml",
    ]);
  });

  it("ignores $ref substrings inside quoted YAML scalar values", () => {
    const yaml = [
      "openapi: 3.0.4",
      "info:",
      '  description: "Use $ref: ./inside-double.yaml for fragments"',
      '  x-escaped: "Quote \\"$ref\\": ./escaped-double.yaml"',
      '  x-example: \'{"$ref": "./inside-single.yaml"}\'',
      "  x-single-escaped: 'It''s $ref: ./escaped-single.yaml'",
      "paths:",
      "  /real:",
      "    $ref: ./real.yaml",
    ].join("\n");

    expect(extractExternalRefs(yaml, "/app/openapi.yaml")).toEqual([
      "/app/real.yaml",
    ]);
  });

  it("handles sequence-item block scalars and plain scalars ending in > or |", () => {
    const yaml = [
      "openapi: 3.0.4",
      "paths:",
      "  /items:",
      "    get:",
      "      summary: Return items where price >",
      "      parameters:",
      "        - description: |",
      "            $ref: ./fake-in-seq-mapping.yaml",
      "          $ref: ./real-in-seq-mapping.yaml",
      "        - |",
      "          $ref: ./fake-in-seq-scalar.yaml",
      "        - $ref: ./real-after-seq-scalar.yaml",
      "      responses:",
      '        "200":',
      "          $ref: ./response.yaml",
    ].join("\n");

    expect(extractExternalRefs(yaml, "/app/openapi.yaml")).toEqual([
      "/app/real-in-seq-mapping.yaml",
      "/app/real-after-seq-scalar.yaml",
      "/app/response.yaml",
    ]);
  });

  it("ignores $ref substrings inside plain and multiline quoted scalars", () => {
    const yaml = [
      "openapi: 3.0.4",
      "info:",
      "  summary: See $ref:./README.md for details",
      '  description: "First line',
      "$ref: ./multiline.yaml",
      '"',
      "paths:",
      "  /real:",
      "    $ref: ./real.yaml",
    ].join("\n");

    expect(extractExternalRefs(yaml, "/app/openapi.yaml")).toEqual([
      "/app/real.yaml",
    ]);
  });

  it("extracts $refs from fragments that use explicit YAML tags", () => {
    const yaml = [
      "type: object",
      "properties:",
      "  count: !!int '3'",
      "  name: !!str 42",
      "  owner:",
      "    $ref: ./owner.yaml",
    ].join("\n");

    expect(extractExternalRefs(yaml, "/app/schemas/pet.yaml")).toEqual([
      "/app/schemas/owner.yaml",
    ]);
  });

  it("traverses a pre-parsed document instead of re-parsing the content", () => {
    const content = "openapi: [not, terminated";
    const document = {
      openapi: "3.0.4",
      components: { schemas: { Pet: { $ref: "./pet.yaml" } } },
    };

    expect(extractExternalRefs(content, "/app/openapi.yaml")).toEqual([]);
    expect(extractExternalRefs(content, "/app/openapi.yaml", document)).toEqual(
      ["/app/pet.yaml"],
    );
  });

  it("handles YAML anchors and aliases without infinite loops", () => {
    const yaml = [
      "openapi: 3.0.4",
      "components:",
      "  schemas:",
      "    Shared: &shared",
      "      $ref: ./shared.yaml",
      "    Alias: *shared",
      "paths:",
      "  /real:",
      "    $ref: ./real.yaml",
    ].join("\n");

    expect(extractExternalRefs(yaml, "/app/openapi.yaml")).toEqual([
      "/app/shared.yaml",
      "/app/real.yaml",
    ]);
  });
});

describe("collectSpecInputs", () => {
  it("collects transitive $refs and tolerates cycles", async () => {
    const dir = await tempDir();
    await mkdir(path.join(dir, "schemas"), { recursive: true });
    const entry = path.join(dir, "openapi.yaml");
    const pet = path.join(dir, "schemas", "pet.yaml");
    const owner = path.join(dir, "schemas", "owner.yaml");

    await writeFile(
      entry,
      'openapi: 3.0.4\ncomponents:\n  schemas:\n    Pet:\n      $ref: "./schemas/pet.yaml"\n',
      "utf8",
    );
    await writeFile(
      pet,
      'type: object\nproperties:\n  owner:\n    $ref: "./owner.yaml"\n',
      "utf8",
    );
    await writeFile(
      owner,
      'type: object\nproperties:\n  pet:\n    $ref: "./pet.yaml"\n',
      "utf8",
    );

    const inputs = await collectSpecInputs(entry);

    expect(inputs.referencedFiles.map((file) => file.relativePath)).toEqual([
      "schemas/owner.yaml",
      "schemas/pet.yaml",
    ]);
    expect(inputs.referencedFiles.every((file) => file.content !== null)).toBe(
      true,
    );
    expect(inputs.watchFiles).toEqual([entry, pet, owner]);
    expect(inputs.watchDirs).toEqual([]);
  });

  it("records missing $ref targets without throwing and watches their directory", async () => {
    const dir = await tempDir();
    const entry = path.join(dir, "openapi.yaml");
    await writeFile(
      entry,
      'openapi: 3.0.4\ncomponents:\n  schemas:\n    Missing:\n      $ref: "./missing.yaml"\n',
      "utf8",
    );

    const inputs = await collectSpecInputs(entry);

    expect(inputs.referencedFiles).toEqual([
      {
        content: null,
        filePath: path.join(dir, "missing.yaml"),
        relativePath: "missing.yaml",
      },
    ]);
    // Only existing files go in `watchFiles`; the directory is watched so
    // creating the file later invalidates the build.
    expect(inputs.watchFiles).toEqual([entry]);
    expect(inputs.watchDirs).toEqual([dir]);
  });

  it("watches the nearest existing directory above a missing target", async () => {
    const dir = await tempDir();
    await mkdir(path.join(dir, "schemas"), { recursive: true });
    const entry = path.join(dir, "openapi.yaml");
    await writeFile(
      entry,
      [
        "openapi: 3.0.4",
        "components:",
        "  schemas:",
        "    A:",
        "      $ref: ./schemas/missing-a.yaml",
        "    B:",
        "      $ref: ./nowhere/deep/missing-b.yaml",
        "    C:",
        "      $ref: ./schemas/missing-c.yaml",
      ].join("\n"),
      "utf8",
    );

    const inputs = await collectSpecInputs(entry);

    expect(inputs.referencedFiles.map((file) => file.relativePath)).toEqual([
      "nowhere/deep/missing-b.yaml",
      "schemas/missing-a.yaml",
      "schemas/missing-c.yaml",
    ]);
    expect(inputs.referencedFiles.every((file) => file.content === null)).toBe(
      true,
    );
    // Existing directories are watched once each, in discovery order.
    expect(inputs.watchFiles).toEqual([entry]);
    expect(inputs.watchDirs).toEqual([path.join(dir, "schemas"), dir]);
  });

  it("reuses a preloaded entry document", async () => {
    const dir = await tempDir();
    const entry = path.join(dir, "openapi.yaml");
    const pet = path.join(dir, "pet.yaml");
    const content = "openapi: 3.0.4\n";
    await writeFile(entry, content, "utf8");
    await writeFile(pet, "type: object\n", "utf8");

    const document = {
      openapi: "3.0.4",
      components: { schemas: { Pet: { $ref: "./pet.yaml" } } },
    };

    const fromContent = await collectSpecInputs(entry, Buffer.from(content));
    expect(fromContent.referencedFiles).toEqual([]);

    const fromDocument = await collectSpecInputs(
      entry,
      Buffer.from(content),
      document,
    );
    expect(
      fromDocument.referencedFiles.map((file) => file.relativePath),
    ).toEqual(["pet.yaml"]);
    expect(fromDocument.watchFiles).toEqual([entry, pet]);
    expect(fromDocument.watchDirs).toEqual([]);
  });
});
