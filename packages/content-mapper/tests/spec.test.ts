import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  isOpenApiDocument,
  isOpenApiFile,
  isSpecId,
  matchesSpecFilter,
  moduleSpecifier,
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
});
