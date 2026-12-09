import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  apicalOas,
  apicalOasRollup,
  type PluginOptions,
} from "../src/plugin.js";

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

function setupEsbuild(options?: PluginOptions): CapturedPlugin {
  const captured: CapturedPlugin = {};
  apicalOas(options).setup({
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
  it("resolves an OpenAPI spec relative to its importer", async () => {
    const plugin = setupEsbuild();

    const resolved = (await plugin.resolve!({
      importer: path.join(import.meta.dirname, "fixtures", "main.ts"),
      path: "./mini.yaml",
      resolveDir: path.join(import.meta.dirname, "fixtures"),
    })) as ResolveResult | undefined;

    expect(resolved).toEqual({
      namespace: "apical-oas",
      path: FIXTURE,
    });
  });

  it("resolves an OpenAPI spec against the build root when there is no importer", async () => {
    const plugin = setupEsbuild();

    await expect(
      plugin.resolve!({
        importer: "",
        path: "./fixtures/mini.yaml",
        resolveDir: import.meta.dirname,
      }),
    ).resolves.toEqual({ namespace: "apical-oas", path: FIXTURE });
  });

  it("leaves non-OpenAPI YAML files and unrelated imports alone", async () => {
    const plugin = setupEsbuild();
    const configPath = path.join(cacheDir, "config.yaml");
    await writeFile(configPath, "port: 3000\n", "utf8");

    await expect(
      plugin.resolve!({
        importer: path.join(cacheDir, "main.ts"),
        path: "./config.yaml",
        resolveDir: cacheDir,
      }),
    ).resolves.toBeUndefined();

    await expect(
      plugin.resolve!({
        importer: "/app/src/main.ts",
        path: "./main.ts",
        resolveDir: "/app/src",
      }),
    ).resolves.toBeUndefined();
  });

  it("honours include and exclude filter options", async () => {
    const plugin = setupEsbuild({ include: /\.openapi\.ya?ml$/ });

    await expect(
      plugin.resolve!({
        importer: path.join(import.meta.dirname, "fixtures", "main.ts"),
        path: "./mini.yaml",
        resolveDir: path.join(import.meta.dirname, "fixtures"),
      }),
    ).resolves.toBeUndefined();

    const spec = path.join(cacheDir, "petstore.openapi.yaml");
    await writeFile(spec, "openapi: 3.0.4\ninfo:\n  title: Pet\n", "utf8");

    await expect(
      plugin.resolve!({
        importer: path.join(cacheDir, "main.ts"),
        path: "./petstore.openapi.yaml",
        resolveDir: cacheDir,
      }),
    ).resolves.toEqual({ namespace: "apical-oas", path: spec });
  });

  it("loads the generated facade and watches external $ref targets", async () => {
    const plugin = setupEsbuild();
    const schemaFile = path.join(cacheDir, "thing.yaml");
    const entryFile = path.join(cacheDir, "api.yaml");
    await writeFile(
      schemaFile,
      "type: object\nrequired: [id]\nproperties:\n  id:\n    type: string\n",
      "utf8",
    );
    await writeFile(
      entryFile,
      [
        "openapi: 3.0.4",
        "info: { title: Split, version: 1.0.0 }",
        "paths:",
        "  /things:",
        "    get:",
        "      operationId: listThings",
        "      responses:",
        '        "200":',
        "          description: ok",
        "          content:",
        "            application/json:",
        "              schema:",
        '                $ref: "./thing.yaml"',
      ].join("\n"),
      "utf8",
    );

    const result = (await plugin.load!({
      namespace: "apical-oas",
      path: entryFile,
    })) as LoadResult;

    expect(result.loader).toBe("ts");
    expect(result.resolveDir).toBe(cacheDir);
    expect(result.watchFiles).toEqual([entryFile, schemaFile]);
    expect(result.contents).toContain("client/index.ts");
    expect(result.contents).toContain("schemas/index.ts");
  });
});

describe("apicalOasRollup (vite, rollup)", () => {
  it("resolves OpenAPI specs and ignores non-OpenAPI YAML and other modules", async () => {
    const plugin = apicalOasRollup();
    const configPath = path.join(cacheDir, "config.yaml");
    await writeFile(configPath, "port: 3000\n", "utf8");

    await expect(
      plugin.resolveId(
        "./mini.yaml",
        path.join(import.meta.dirname, "fixtures", "main.ts"),
      ),
    ).resolves.toEqual({
      id: FIXTURE,
      moduleSideEffects: false,
    });
    await expect(
      plugin.resolveId("./config.yaml", path.join(cacheDir, "main.ts")),
    ).resolves.toBeNull();
    await expect(
      plugin.resolveId("./main.ts", "/app/src/main.ts"),
    ).resolves.toBeNull();
  });

  it("honours include and exclude filter options", async () => {
    const plugin = apicalOasRollup({ exclude: /mini\.yaml$/ });

    await expect(
      plugin.resolveId(
        "./mini.yaml",
        path.join(import.meta.dirname, "fixtures", "main.ts"),
      ),
    ).resolves.toBeNull();
    await expect(plugin.load(FIXTURE)).resolves.toBeNull();
  });

  it("loads the facade, ignores non-OpenAPI modules and registers $ref watch files", async () => {
    const plugin = apicalOasRollup();
    const configPath = path.join(cacheDir, "config.yaml");
    await writeFile(configPath, "port: 3000\n", "utf8");

    const schemaFile = path.join(cacheDir, "thing.yaml");
    const entryFile = path.join(cacheDir, "api.yaml");
    await writeFile(
      schemaFile,
      "type: object\nrequired: [id]\nproperties:\n  id:\n    type: string\n",
      "utf8",
    );
    await writeFile(
      entryFile,
      [
        "openapi: 3.0.4",
        "info: { title: Split, version: 1.0.0 }",
        "paths:",
        "  /things:",
        "    get:",
        "      operationId: listThings",
        "      responses:",
        '        "200":',
        "          description: ok",
        "          content:",
        "            application/json:",
        "              schema:",
        '                $ref: "./thing.yaml"',
      ].join("\n"),
      "utf8",
    );

    const addWatchFile = vi.fn();
    const loaded = await plugin.load.call({ addWatchFile }, entryFile);
    expect(loaded?.moduleSideEffects).toBe(false);
    expect(loaded?.code).toContain('export * from "');
    expect(addWatchFile).toHaveBeenCalledWith(schemaFile);

    await expect(plugin.load(configPath)).resolves.toBeNull();
    await expect(plugin.load("/app/src/main.ts")).resolves.toBeNull();
  });

  it("runs before the default pipeline", () => {
    expect(apicalOasRollup().enforce).toBe("pre");
  });

  it("ignores query-suffixed requests like ?raw and ?url", async () => {
    const plugin = apicalOasRollup();
    const parent = path.join(import.meta.dirname, "fixtures", "main.ts");

    await expect(
      plugin.resolveId("./mini.yaml?raw", parent),
    ).resolves.toBeNull();
    await expect(
      plugin.resolveId("./mini.yaml?url", parent),
    ).resolves.toBeNull();
    await expect(plugin.load(`${FIXTURE}?raw`)).resolves.toBeNull();
    await expect(plugin.load(`${FIXTURE}?url`)).resolves.toBeNull();
  });

  it("forwards extraProps generator options in both plugins", async () => {
    const esbuildCache = await mkdtemp(path.join(tmpdir(), "cm-esbuild-opt-"));
    const rollupCache = await mkdtemp(path.join(tmpdir(), "cm-rollup-opt-"));
    try {
      const esbuildPlugin = setupEsbuild({
        cacheDir: esbuildCache,
        extraProps: "strict",
      });
      const esbuildResult = (await esbuildPlugin.load!({
        namespace: "apical-oas",
        path: FIXTURE,
      })) as LoadResult;
      const esbuildSchemaPath = path.resolve(
        path.dirname(FIXTURE),
        /from "([^"]+schemas\/index\.ts)"/.exec(esbuildResult.contents)![1]!,
      );
      expect(
        await readFile(
          path.join(path.dirname(esbuildSchemaPath), "Thing.ts"),
          "utf8",
        ),
      ).toContain(".strict()");

      const rollupPlugin = apicalOasRollup({
        cacheDir: rollupCache,
        extraProps: "strict",
      });
      const rollupLoaded = await rollupPlugin.load.call({}, FIXTURE);
      const rollupSchemaPath = path.resolve(
        path.dirname(FIXTURE),
        /from "([^"]+schemas\/index\.ts)"/.exec(rollupLoaded!.code)![1]!,
      );
      expect(
        await readFile(
          path.join(path.dirname(rollupSchemaPath), "Thing.ts"),
          "utf8",
        ),
      ).toContain(".strict()");
    } finally {
      await rm(esbuildCache, { recursive: true, force: true });
      await rm(rollupCache, { recursive: true, force: true });
    }
  });
});
