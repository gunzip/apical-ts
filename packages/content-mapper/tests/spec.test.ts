import { describe, expect, it } from "vitest";

import { moduleSpecifier, resolveSpecPath, isSpecId } from "../src/spec.js";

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
