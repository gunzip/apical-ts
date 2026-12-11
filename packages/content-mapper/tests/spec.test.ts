import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  assertOpenApiYamlValid,
  documentLooksLikeOpenApi,
  isOpenApiDocument,
  isOpenApiFile,
  isRelativeOrAbsolutePath,
  isSpecId,
  matchesSpecFilter,
  moduleSpecifier,
  parseSpecContent,
  parseYamlDocument,
  readSpecFile,
  resolveSpecPath,
} from "../src/spec.js";

const temporaryDirectories: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "content-mapper-spec-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("isSpecId", () => {
  it("accepts yaml specifiers", () => {
    expect(isSpecId("petstore.yaml")).toBe(true);
    expect(isSpecId("./specs/petstore.yml")).toBe(true);
    expect(isSpecId("/abs/PETSTORE.YAML")).toBe(true);
  });

  it("rejects other files and raw requests", () => {
    expect(isSpecId("petstore.json")).toBe(false);
    expect(isSpecId("client/index.ts")).toBe(false);
    // `?raw` asks the bundler for the text of the file, not for the client.
    expect(isSpecId("./petstore.yaml?raw")).toBe(false);
  });
});

describe("isRelativeOrAbsolutePath", () => {
  it("recognizes relative and absolute filesystem paths", () => {
    expect(isRelativeOrAbsolutePath("./petstore.yaml")).toBe(true);
    expect(isRelativeOrAbsolutePath("../shared/petstore.yaml")).toBe(true);
    expect(isRelativeOrAbsolutePath(".\\petstore.yaml")).toBe(true);
    expect(isRelativeOrAbsolutePath("..\\shared\\petstore.yaml")).toBe(true);
    expect(isRelativeOrAbsolutePath("/abs/petstore.yaml")).toBe(true);
  });

  it("rejects bare package specifiers and subpath imports", () => {
    expect(isRelativeOrAbsolutePath("acme/petstore.yaml")).toBe(false);
    expect(isRelativeOrAbsolutePath("@acme/api/petstore.yaml")).toBe(false);
    expect(isRelativeOrAbsolutePath("petstore.yaml")).toBe(false);
    expect(isRelativeOrAbsolutePath("#specs/petstore.yaml")).toBe(false);
  });
});

describe("isOpenApiDocument", () => {
  it("recognizes OpenAPI 3.x and Swagger 2.0 YAML documents", () => {
    expect(isOpenApiDocument("openapi: 3.0.4\ninfo:\n  title: Pet\n")).toBe(
      true,
    );
    expect(
      isOpenApiDocument("---\n# comment\n\"openapi\": '3.1.0' # latest\n"),
    ).toBe(true);
    expect(isOpenApiDocument('\uFEFFswagger: "2.0"\ninfo: {}\n')).toBe(true);
    expect(isOpenApiDocument("info:\n  title: Late\nopenapi: 3.0.3\n")).toBe(
      true,
    );
    expect(isOpenApiDocument('openapi:\n  "3.0.4"\n')).toBe(true);
    expect(isOpenApiDocument('{"openapi": "3.1.0", "info": {}}')).toBe(true);
    expect(
      isOpenApiDocument(
        '---\n# json in yaml\n{"openapi": "3.1.0", "info": {}}',
      ),
    ).toBe(true);
    expect(isOpenApiDocument('--- {"openapi": "3.0.4", "info": {}}')).toBe(
      true,
    );
    expect(isOpenApiDocument("{ openapi: 3.0.4, info: { title: Pet } }")).toBe(
      true,
    );
    expect(
      isOpenApiDocument(
        "{ info: { note: '{ openapi: 3.0.4 }', items: [1, { swagger: '2.0' }] }, openapi: '3.1.0' }",
      ),
    ).toBe(true);
    expect(isOpenApiDocument("swagger: 2.0\ninfo:\n  title: Legacy\n")).toBe(
      true,
    );
    expect(
      isOpenApiDocument("  openapi: 3.0.4\n  info:\n    title: Indented\n"),
    ).toBe(true);
  });

  it("rejects non-OpenAPI YAML files and fragments", () => {
    expect(isOpenApiDocument("")).toBe(false);
    expect(isOpenApiDocument("Pet:\n  type: object\n")).toBe(false);
    expect(isOpenApiDocument("# openapi: 3.0.4\nfoo: bar\n")).toBe(false);
    expect(isOpenApiDocument("server:\n  openapi: 3.0.4\n")).toBe(false);
    expect(isOpenApiDocument("{ server: { openapi: 3.0.4 } }")).toBe(false);
    expect(isOpenApiDocument('{ info: { title: "openapi: 3.0.4" } }')).toBe(
      false,
    );
    expect(
      isOpenApiDocument('info:\n  description: "\nopenapi: 3.0.4\n"\n'),
    ).toBe(false);
    expect(isOpenApiDocument("---\nfoo: 1\n---\nopenapi: 3.0.4\n")).toBe(false);
    expect(isOpenApiDocument("openapi:\n  enabled: true\n")).toBe(false);
    expect(isOpenApiDocument("- item1\n- item2\n")).toBe(false);
    expect(isOpenApiDocument('{"name": "config"}')).toBe(false);
  });

  it("accepts numeric versions parsed by the default YAML schema", () => {
    expect(isOpenApiDocument("openapi: 3.1\ninfo:\n  title: Pet\n")).toBe(true);
    expect(isOpenApiDocument("openapi: 3\ninfo: {}\n")).toBe(true);
    expect(isOpenApiDocument("swagger: 2.0\ninfo:\n  title: Legacy\n")).toBe(
      true,
    );
    expect(isOpenApiDocument("swagger: 2\ninfo: {}\n")).toBe(true);
  });

  it("rejects non-version values such as booleans and arbitrary strings", () => {
    expect(isOpenApiDocument("openapi: true\ninfo: {}\n")).toBe(false);
    expect(isOpenApiDocument("openapi: hello\ninfo: {}\n")).toBe(false);
    expect(isOpenApiDocument('openapi: "hello"\ninfo: {}\n')).toBe(false);
    expect(isOpenApiDocument("swagger: false\ninfo: {}\n")).toBe(false);
  });

  it("accepts explicitly tagged version values", () => {
    expect(isOpenApiDocument("openapi: !!str 3.1.0\ninfo: {}\n")).toBe(true);
    expect(isOpenApiDocument("swagger: !!str 2.0\ninfo: {}\n")).toBe(true);
  });
});

describe("parseYamlDocument", () => {
  it("parses explicit YAML tags instead of rejecting the document", () => {
    expect(parseYamlDocument("count: !!int '3'\nname: !!str 42\n")).toEqual({
      count: 3,
      name: "42",
    });
  });

  it("returns undefined for malformed or multi-document input", () => {
    expect(parseYamlDocument("count: [1, 2\n")).toBeUndefined();
    expect(parseYamlDocument("---\nfoo: 1\n---\nbar: 2\n")).toBeUndefined();
  });

  it("preserves parser failures for identifiable OpenAPI files", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "broken.yaml");
    await writeFile(file, "openapi: 3.0.4\npaths: [\n", "utf8");

    await expect(isOpenApiFile(file)).rejects.toThrow(/unexpected end|flow/i);
  });

  it("throws parse errors for malformed single-line JSON OpenAPI specs and BOM-prefixed YAML", async () => {
    const dir = await tempDir();
    const jsonSpec = path.join(dir, "broken-json.yaml");
    await writeFile(jsonSpec, '{"openapi": "3.0.4", "paths": [', "utf8");
    await expect(isOpenApiFile(jsonSpec)).rejects.toThrow();

    const bomSpec = path.join(dir, "broken-bom.yaml");
    await writeFile(bomSpec, "\uFEFFopenapi: 3.0.4\npaths: [\n", "utf8");
    const parsedBom = await readSpecFile(bomSpec);
    expect(() => assertOpenApiYamlValid(parsedBom)).toThrow();
  });

  it("ignores malformed non-OpenAPI YAML with indented swagger/openapi keys", async () => {
    const dir = await tempDir();
    const config = path.join(dir, "broken-config.yaml");
    await writeFile(
      config,
      "settings:\n  swagger: true\n  broken: [\n",
      "utf8",
    );

    await expect(isOpenApiFile(config)).resolves.toBe(false);
  });

  it("throws parse errors for malformed JSON-in-YAML specs where openapi/swagger is not the first key", async () => {
    const dir = await tempDir();
    const reorderedOpenApi = path.join(dir, "reordered-openapi.yaml");
    await writeFile(
      reorderedOpenApi,
      '{"info":{"title":"API"},"openapi":"3.0.4","paths":[',
      "utf8",
    );
    await expect(isOpenApiFile(reorderedOpenApi)).rejects.toThrow();

    const reorderedSwagger = path.join(dir, "reordered-swagger.yaml");
    await writeFile(
      reorderedSwagger,
      '{\n  "info": {"title": "API"},\n  "swagger": 2.0,\n  "paths": [\n',
      "utf8",
    );
    await expect(isOpenApiFile(reorderedSwagger)).rejects.toThrow();
  });
});

describe("documentLooksLikeOpenApi", () => {
  it("recognizes parsed OpenAPI objects", () => {
    expect(documentLooksLikeOpenApi({ openapi: "3.0.4" })).toBe(true);
    expect(documentLooksLikeOpenApi({ openapi: 3.1 })).toBe(true);
    expect(documentLooksLikeOpenApi({ swagger: 2 })).toBe(true);
    expect(documentLooksLikeOpenApi({ info: {} })).toBe(false);
    expect(documentLooksLikeOpenApi(null)).toBe(false);
    expect(documentLooksLikeOpenApi([{ openapi: "3.0.4" }])).toBe(false);
  });
});

describe("readSpecFile", () => {
  it("returns the raw content and the parsed document, memoized per revision", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "petstore.yaml");
    const content = "\uFEFFopenapi: 3.1\ninfo:\n  title: Pet\n";
    await writeFile(file, content, "utf8");

    const parsed = await readSpecFile(file);

    expect(parsed.content).toBe(content);
    expect(documentLooksLikeOpenApi(parsed.document)).toBe(true);
    expect(parsed.size).toBe(Buffer.byteLength(content));
    expect(parsed.mtimeMs).toBeGreaterThan(0);
    await expect(readSpecFile(file)).resolves.toBe(parsed);
  });

  it("re-reads the file when the revision changes", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "petstore.yaml");
    await writeFile(file, "openapi: 3.0.4\n", "utf8");
    await expect(readSpecFile(file)).resolves.toMatchObject({
      content: "openapi: 3.0.4\n",
    });

    await writeFile(file, "port: 3000\n", "utf8");

    const updated = await readSpecFile(file);
    expect(updated.content).toBe("port: 3000\n");
    expect(documentLooksLikeOpenApi(updated.document)).toBe(false);
  });

  it("reuses the cached parse while the bytes are unchanged", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "petstore.yaml");
    await writeFile(file, "openapi: 3.0.4\ninfo:\n  title: Pet\n", "utf8");

    const first = await readSpecFile(file);
    const second = await readSpecFile(file);

    expect(second).toBe(first);
    expect(second.document).toBe(first.document);
    expect(second.content).toBe(first.content);
  });

  it("re-parses and replaces the cached entry when the content changes", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "petstore.yaml");
    await writeFile(file, "openapi: 3.0.4\ninfo:\n  title: Pet\n", "utf8");
    const first = await readSpecFile(file);

    await writeFile(file, "openapi: 3.0.4\ninfo:\n  title: Store\n", "utf8");
    const second = await readSpecFile(file);

    expect(second).not.toBe(first);
    expect(second.document).not.toBe(first.document);
    expect(second.content).toContain("title: Store");
  });

  it("detects same-size rewrites even when the mtime is restored", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "petstore.yaml");
    const original = "openapi: 3.0.4\ninfo:\n  title: A\n";
    const updated = "openapi: 3.0.4\ninfo:\n  title: B\n";
    const restored = new Date("2024-01-01T00:00:00Z");

    await writeFile(file, original, "utf8");
    await utimes(file, restored, restored);
    const first = await readSpecFile(file);
    expect(first.content).toBe(original);

    await writeFile(file, updated, "utf8");
    await utimes(file, restored, restored);
    const stats = await stat(file);
    // The stale-cache trigger: identical size and mtime, different content.
    expect(stats.size).toBe(Buffer.byteLength(original));
    expect(stats.mtimeMs).toBe(first.mtimeMs);

    const second = await readSpecFile(file);
    expect(second).not.toBe(first);
    expect(second.content).toBe(updated);
    expect(second.document).toMatchObject({ info: { title: "B" } });
  });

  it("rejects missing files", async () => {
    const dir = await tempDir();
    await expect(
      readSpecFile(path.join(dir, "missing.yaml")),
    ).rejects.toThrow();
  });
});

describe("isOpenApiFile", () => {
  it("checks the file on disk and returns false for non-OpenAPI or missing paths", async () => {
    const dir = await tempDir();
    const spec = path.join(dir, "petstore.yaml");
    const config = path.join(dir, "config.yaml");
    await writeFile(spec, "openapi: 3.0.4\ninfo:\n  title: Pet\n", "utf8");
    await writeFile(config, "port: 3000\n", "utf8");

    await expect(isOpenApiFile(spec)).resolves.toBe(true);
    await expect(isOpenApiFile(config)).resolves.toBe(false);
    await expect(isOpenApiFile(path.join(dir, "missing.yaml"))).resolves.toBe(
      false,
    );
  });
});

describe("matchesSpecFilter", () => {
  it("applies include and exclude matchers", () => {
    expect(matchesSpecFilter("/app/petstore.yaml")).toBe(true);
    expect(
      matchesSpecFilter("/app/petstore.openapi.yaml", {
        include: /\.openapi\.ya?ml$/,
      }),
    ).toBe(true);
    expect(
      matchesSpecFilter("/app/config.yaml", { include: /\.openapi\.ya?ml$/ }),
    ).toBe(false);
    expect(
      matchesSpecFilter("/app/fixtures/mock.yaml", {
        exclude: (file) => file.includes("/fixtures/"),
      }),
    ).toBe(false);
  });

  it("evaluates global and sticky matchers from index zero every time", () => {
    const include = /\.openapi\.ya?ml$/g;

    expect(matchesSpecFilter("/app/a.openapi.yaml", { include })).toBe(true);
    expect(matchesSpecFilter("/app/b.openapi.yaml", { include })).toBe(true);
    expect(include.lastIndex).toBe(0);

    const exclude = /\/fixtures\//y;
    exclude.lastIndex = 42;

    expect(matchesSpecFilter("/app/fixtures/x.yaml", { exclude })).toBe(false);
    expect(exclude.lastIndex).toBe(42);
  });
});

describe("resolveSpecPath", () => {
  it("resolves relative to the importer", () => {
    expect(resolveSpecPath("./petstore.yaml", "/app/src/main.ts")).toBe(
      "/app/src/petstore.yaml",
    );
  });

  it("resolves relative to the resolve directory when there is no importer", () => {
    expect(resolveSpecPath("./petstore.yaml", undefined, "/app")).toBe(
      "/app/petstore.yaml",
    );
  });

  it("keeps absolute paths untouched", () => {
    expect(resolveSpecPath("/specs/petstore.yaml", "/app/src/main.ts")).toBe(
      "/specs/petstore.yaml",
    );
  });
});

describe("moduleSpecifier", () => {
  it("always starts with ./ or ../", () => {
    expect(
      moduleSpecifier("/app/petstore.yaml", "/app/.apical/abc/client/index.ts"),
    ).toBe("./.apical/abc/client/index.ts");
    expect(
      moduleSpecifier("/app/src/petstore.yaml", "/app/.apical/abc/index.ts"),
    ).toBe("../.apical/abc/index.ts");
  });

  it("keeps raw paths by default and encodes them for URL resolvers", () => {
    const from = "/app/petstore.yaml";
    const target = "/app/.apical/50% off/c#d/q?x/index.ts";

    expect(moduleSpecifier(from, target)).toBe(
      "./.apical/50% off/c#d/q?x/index.ts",
    );
    expect(moduleSpecifier(from, target, { url: true })).toBe(
      "./.apical/50%25%20off/c%23d/q%3Fx/index.ts",
    );
    expect(moduleSpecifier(from, "/app/.apical/abc/index.ts", {})).toBe(
      "./.apical/abc/index.ts",
    );
  });
});

describe("parseSpecContent", () => {
  it("parses valid OpenAPI, non-OpenAPI, and invalid YAML buffers in memory", () => {
    const openapi = parseSpecContent(
      "openapi: 3.0.4\ninfo:\n  title: Mem\n  version: 1.0.0\n",
    );
    expect(openapi.parseError).toBeUndefined();
    expect(documentLooksLikeOpenApi(openapi.document)).toBe(true);
    expect(() => assertOpenApiYamlValid(openapi)).not.toThrow();

    const fragment = parseSpecContent("Pet:\n  type: object\n");
    expect(fragment.parseError).toBeUndefined();
    expect(documentLooksLikeOpenApi(fragment.document)).toBe(false);

    const invalidOpenApi = parseSpecContent("openapi: 3.0.4\npaths: [broken\n");
    expect(invalidOpenApi.parseError).toBeInstanceOf(Error);
    expect(() => assertOpenApiYamlValid(invalidOpenApi)).toThrow();

    const invalidOther = parseSpecContent("other: [broken\n");
    expect(invalidOther.parseError).toBeInstanceOf(Error);
    expect(() => assertOpenApiYamlValid(invalidOther)).not.toThrow();
  });
});
