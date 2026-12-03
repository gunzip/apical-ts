import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { load, resolve } from "../src/hook.js";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "mini.yaml");

const nextResolve = vi.fn(async (specifier: string) => ({
  format: "module",
  url: `resolved:${specifier}`,
}));

const nextLoad = vi.fn(async (url: string) => ({
  format: "module",
  source: `loaded:${url}`,
}));

let cacheDir: string;

beforeEach(async () => {
  cacheDir = await mkdtemp(path.join(tmpdir(), "content-mapper-hook-"));
  vi.stubEnv("APICAL_CACHE_DIR", cacheDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await rm(cacheDir, { recursive: true, force: true });
});

describe("resolve", () => {
  it("turns a relative spec import into a module URL", async () => {
    const result = await resolve(
      "./petstore.yaml",
      { parentURL: "file:///app/src/main.ts" },
      nextResolve,
    );

    expect(result).toEqual({
      format: "module",
      shortCircuit: true,
      url: "file:///app/src/petstore.yaml",
    });
    expect(nextResolve).not.toHaveBeenCalled();
  });

  it("leaves other imports to the default resolver", async () => {
    await resolve(
      "./main.ts",
      { parentURL: "file:///app/src/app.ts" },
      nextResolve,
    );

    expect(nextResolve).toHaveBeenCalledWith("./main.ts", {
      parentURL: "file:///app/src/app.ts",
    });
  });

  it("does not intercept a spec without a parent URL", async () => {
    await resolve("./petstore.yaml", {}, nextResolve);

    expect(nextResolve).toHaveBeenCalled();
  });
});

describe("load", () => {
  it("serves the generated client for a spec URL", async () => {
    const result = await load(pathToFileURL(FIXTURE).href, undefined, nextLoad);

    expect(result.format).toBe("module");
    expect(result.shortCircuit).toBe(true);
    const source = result.source as string;
    expect(source).toContain('export * from "');
    expect(source).toContain("client/index.ts");
    expect(nextLoad).not.toHaveBeenCalled();
  });

  it("leaves other files to the default loader", async () => {
    const url = pathToFileURL(
      path.join(import.meta.dirname, "fixtures", "not-a-spec.txt"),
    ).href;

    const result = await load(url, undefined, nextLoad);

    expect(result.source).toBe(`loaded:${url}`);
    expect(nextLoad).toHaveBeenCalled();
  });
});
