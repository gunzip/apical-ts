import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { apicalOas, apicalOasRollup } from "../src/plugin.js";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "mini.yaml");

interface LoadResult {
  contents: string;
  loader: string;
  resolveDir: string;
  watchFiles: string[];
}

interface ResolveResult {
  namespace?: string;
  path: string;
}

interface CapturedPlugin {
  load?: (args: { namespace: string; path: string }) => unknown;
  resolve?: (args: {
    importer: string;
    path: string;
    resolveDir: string;
  }) => unknown;
}

function setupEsbuild(): CapturedPlugin {
  const captured: CapturedPlugin = {};
  apicalOas().setup({
    onLoad(_options, callback) {
      captured.load = callback;
    },
    onResolve(_options, callback) {
      captured.resolve = callback;
    },
  });
  return captured;
}

let cacheDir: string;

beforeEach(async () => {
  cacheDir = await mkdtemp(path.join(tmpdir(), "content-mapper-plugin-"));
  process.env["APICAL_CACHE_DIR"] = cacheDir;
});

afterEach(async () => {
  delete process.env["APICAL_CACHE_DIR"];
  await rm(cacheDir, { recursive: true, force: true });
});

describe("apicalOas (esbuild)", () => {
  it("resolves a spec relative to its importer", () => {
    const plugin = setupEsbuild();

    const resolved = plugin.resolve!({
      importer: "/app/src/main.ts",
      path: "./petstore.yaml",
      resolveDir: "/app/src",
    }) as ResolveResult | undefined;

    expect(resolved).toEqual({
      namespace: "apical-oas",
      path: "/app/src/petstore.yaml",
    });
  });

  it("resolves a spec against the build root when there is no importer", () => {
    const plugin = setupEsbuild();

    expect(
      plugin.resolve!({
        importer: "",
        path: "./specs/api.yml",
        resolveDir: "/app",
      }),
    ).toEqual({ namespace: "apical-oas", path: "/app/specs/api.yml" });
  });

  it("leaves unrelated imports alone", () => {
    const plugin = setupEsbuild();

    expect(
      plugin.resolve!({
        importer: "/app/src/main.ts",
        path: "./main.ts",
        resolveDir: "/app/src",
      }),
    ).toBeUndefined();
  });

  it("loads the generated facade with the spec directory as resolution root", async () => {
    const plugin = setupEsbuild();

    const result = (await plugin.load!({
      namespace: "apical-oas",
      path: FIXTURE,
    })) as LoadResult;

    expect(result.loader).toBe("ts");
    expect(result.resolveDir).toBe(path.dirname(FIXTURE));
    expect(result.watchFiles).toEqual([FIXTURE]);
    expect(result.contents).toContain("client/index.ts");
    expect(result.contents).toContain("schemas/index.ts");
  });
});

describe("apicalOasRollup (vite, rollup)", () => {
  it("resolves specs and marks them side-effect free", async () => {
    const plugin = apicalOasRollup();

    await expect(
      plugin.resolveId("./petstore.yaml", "/app/src/main.ts"),
    ).resolves.toEqual({
      id: "/app/src/petstore.yaml",
      moduleSideEffects: false,
    });
    await expect(
      plugin.resolveId("./main.ts", "/app/src/main.ts"),
    ).resolves.toBeNull();
  });

  it("loads the facade and ignores other modules", async () => {
    const plugin = apicalOasRollup();

    const loaded = await plugin.load(FIXTURE);
    expect(loaded?.moduleSideEffects).toBe(false);
    expect(loaded?.code).toContain('export * from "');

    await expect(plugin.load("/app/src/main.ts")).resolves.toBeNull();
  });

  it("runs before the default pipeline", () => {
    expect(apicalOasRollup().enforce).toBe("pre");
  });
});
