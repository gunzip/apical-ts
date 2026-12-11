import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pluginMocks = vi.hoisted(() => ({
  onBuild: undefined as (() => void) | undefined,
}));

vi.mock("../src/generator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/generator.js")>();
  return {
    ...actual,
    buildVirtualModuleWithDeps: vi.fn(
      async (
        specPath: string,
        options?: Parameters<typeof actual.buildVirtualModuleWithDeps>[1],
      ) => {
        pluginMocks.onBuild?.();
        return actual.buildVirtualModuleWithDeps(specPath, options);
      },
    ),
  };
});

import { buildVirtualModuleWithDeps } from "../src/generator.js";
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
  watchDirs: string[];
  watchFiles: string[];
}

type BuildResult = Awaited<ReturnType<typeof buildVirtualModuleWithDeps>> & {
  watchDirs?: string[];
};

interface ResolveResult {
  namespace?: string;
  path: string;
}

interface CapturedPlugin {
  load?: (args: {
    namespace: string;
    path: string;
    suffix?: string;
  }) => unknown;
  loadFile?: (args: {
    namespace: string;
    path: string;
    suffix?: string;
  }) => unknown;
  resolve?: (args: {
    importer: string;
    path: string;
    resolveDir: string;
    suffix?: string;
  }) => unknown;
}

function setupEsbuild(options?: PluginOptions): CapturedPlugin {
  const captured: CapturedPlugin = {};
  apicalOas(options).setup({
    onLoad(loadOptions, callback) {
      if (loadOptions.namespace === "file") {
        captured.loadFile = callback;
      } else {
        captured.load = callback;
      }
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
  pluginMocks.onBuild = undefined;
  vi.restoreAllMocks();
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

  it("leaves bare package specifiers to esbuild even when a matching local file exists", async () => {
    const plugin = setupEsbuild();
    const shadowedDir = path.join(cacheDir, "acme");
    await mkdir(shadowedDir, { recursive: true });
    await writeFile(
      path.join(shadowedDir, "mini.yaml"),
      "openapi: 3.0.4\ninfo:\n  title: Shadow\n  version: 1.0.0\npaths: {}\n",
      "utf8",
    );

    await expect(
      plugin.resolve!({
        importer: path.join(cacheDir, "main.ts"),
        path: "acme/mini.yaml",
        resolveDir: cacheDir,
      }),
    ).resolves.toBeUndefined();
  });

  it("ignores ?raw/?url requests even though esbuild reports the suffix separately from the path", async () => {
    const plugin = setupEsbuild();
    const specPath = path.join(cacheDir, "petstore.yaml");
    await writeFile(specPath, await readFile(FIXTURE, "utf8"), "utf8");
    const resolveArgs = {
      importer: path.join(cacheDir, "main.ts"),
      path: "./petstore.yaml",
      resolveDir: cacheDir,
    };

    await expect(
      plugin.resolve!({ ...resolveArgs, suffix: "?raw" }),
    ).resolves.toBeUndefined();
    await expect(
      plugin.resolve!({ ...resolveArgs, suffix: "?url" }),
    ).resolves.toBeUndefined();
    await expect(
      plugin.resolve!({ ...resolveArgs, suffix: "" }),
    ).resolves.toEqual({ namespace: "apical-oas", path: specPath });

    await expect(
      plugin.loadFile!({ namespace: "file", path: specPath, suffix: "?raw" }),
    ).resolves.toBeUndefined();
    const loaded = (await plugin.loadFile!({
      namespace: "file",
      path: specPath,
    })) as LoadResult;
    expect(loaded.loader).toBe("ts");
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
    expect(result.watchDirs).toEqual([]);
    expect(result.contents).toContain("client/index.ts");
    expect(result.contents).toContain("schemas/index.ts");
  });

  it("forwards directories in the watch list as watchDirs, not watchFiles", async () => {
    const plugin = setupEsbuild();
    const entryFile = path.join(cacheDir, "api.yaml");
    const watchFileDir = await mkdtemp(path.join(tmpdir(), "cm-watch-file-"));
    const watchDir = await mkdtemp(path.join(tmpdir(), "cm-watch-dir-"));
    const vanishedFile = path.join(cacheDir, "not-yet", "thing.yaml");
    try {
      await writeFile(entryFile, "openapi: 3.0.4\n", "utf8");
      vi.mocked(buildVirtualModuleWithDeps).mockResolvedValueOnce({
        code: 'export * from "./schemas/index.js";',
        watchDirs: [watchDir],
        watchFiles: [entryFile, watchFileDir, vanishedFile],
      } as BuildResult);

      const result = (await plugin.load!({
        namespace: "apical-oas",
        path: entryFile,
      })) as LoadResult;

      // A directory reachable from `watchFiles` must move to `watchDirs`, and
      // paths that cannot be stat'ed stay files so a creation is still noticed.
      expect(result.watchFiles).toEqual([entryFile, vanishedFile]);
      expect(result.watchDirs).toEqual([watchDir, watchFileDir]);
      expect(result.contents).toContain("schemas/index.js");
    } finally {
      await rm(watchFileDir, { recursive: true, force: true });
      await rm(watchDir, { recursive: true, force: true });
    }
  });

  it("loads OpenAPI specs resolved into the file namespace (e.g. tsconfig paths) and leaves non-OpenAPI files alone", async () => {
    const configPath = path.join(cacheDir, "config.yaml");
    await writeFile(configPath, "port: 3000\n", "utf8");

    const unfiltered = setupEsbuild();
    const result = (await unfiltered.loadFile!({
      namespace: "file",
      path: FIXTURE,
    })) as LoadResult;

    expect(result.loader).toBe("ts");
    expect(result.resolveDir).toBe(path.dirname(FIXTURE));
    expect(result.contents).toContain("client/index.ts");

    await expect(
      unfiltered.loadFile!({
        namespace: "file",
        path: configPath,
      }),
    ).resolves.toBeUndefined();

    const filtered = setupEsbuild({ exclude: /mini\.yaml$/ });
    await expect(
      filtered.loadFile!({
        namespace: "file",
        path: FIXTURE,
      }),
    ).resolves.toBeUndefined();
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

  it("leaves bare package specifiers to Vite/Rollup even when a matching local file exists", async () => {
    const plugin = apicalOasRollup();
    const shadowedDir = path.join(cacheDir, "acme");
    await mkdir(shadowedDir, { recursive: true });
    await writeFile(
      path.join(shadowedDir, "mini.yaml"),
      "openapi: 3.0.4\ninfo:\n  title: Shadow\n  version: 1.0.0\npaths: {}\n",
      "utf8",
    );

    await expect(
      plugin.resolveId("acme/mini.yaml", path.join(cacheDir, "main.ts")),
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

  it("registers $ref files and directories with addWatchFile", async () => {
    const plugin = apicalOasRollup();
    const entryFile = path.join(cacheDir, "api.yaml");
    const schemaFile = path.join(cacheDir, "thing.yaml");
    const missingDir = path.join(cacheDir, "future");
    await writeFile(entryFile, "openapi: 3.0.4\n", "utf8");
    await writeFile(schemaFile, "type: object\n", "utf8");
    await mkdir(missingDir, { recursive: true });
    vi.mocked(buildVirtualModuleWithDeps).mockResolvedValueOnce({
      code: 'export * from "./schemas/index.js";',
      watchDirs: [missingDir],
      watchFiles: [entryFile, schemaFile, schemaFile, missingDir],
    } as BuildResult);

    const addWatchFile = vi.fn();
    const loaded = await plugin.load.call({ addWatchFile }, entryFile);

    expect(loaded?.moduleSideEffects).toBe(false);
    expect(addWatchFile.mock.calls).toEqual([[schemaFile], [missingDir]]);
  });

  it("serves TypeScript for spec ids, so a host build must transform it", async () => {
    const plugin = apicalOasRollup();

    const loaded = await plugin.load.call({}, FIXTURE);

    expect(loaded?.code).toMatch(/^export \* from ".*\.ts";$/m);
    expect(loaded?.code).not.toMatch(/^export default "/);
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

  it("resolves against resolveDir when importer is a virtual module", async () => {
    const plugin = setupEsbuild();

    await expect(
      plugin.resolve!({
        importer: "virtual:entry",
        path: "./fixtures/mini.yaml",
        resolveDir: import.meta.dirname,
      }),
    ).resolves.toEqual({ namespace: "apical-oas", path: FIXTURE });
  });

  it("suppresses craft stdout while generating in both plugins", async () => {
    const esbuildCache = await mkdtemp(path.join(tmpdir(), "cm-esbuild-std-"));
    const rollupCache = await mkdtemp(path.join(tmpdir(), "cm-rollup-std-"));
    try {
      const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const originalWrite = process.stdout.write;
      pluginMocks.onBuild = () => {
        process.stdout.write("generating...\n");
      };

      const esbuildPlugin = setupEsbuild({ cacheDir: esbuildCache });
      await esbuildPlugin.load!({ namespace: "apical-oas", path: FIXTURE });
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith("generating...\n");
      expect(process.stdout.write).toBe(originalWrite);

      stderr.mockClear();
      const rollupPlugin = apicalOasRollup({ cacheDir: rollupCache });
      await rollupPlugin.load.call({}, FIXTURE);
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith("generating...\n");
      expect(process.stdout.write).toBe(originalWrite);
    } finally {
      await rm(esbuildCache, { recursive: true, force: true });
      await rm(rollupCache, { recursive: true, force: true });
    }
  });

  it("forwards include flags for namespaces in both plugins", async () => {
    const esbuildPlugin = setupEsbuild({
      includeRoutes: true,
      includeServer: true,
    });
    const esbuildResult = (await esbuildPlugin.load!({
      namespace: "apical-oas",
      path: FIXTURE,
    })) as LoadResult;
    expect(esbuildResult.contents).toContain("export * as routes from ");
    expect(esbuildResult.contents).toContain("export * as server from ");

    const rollupPlugin = apicalOasRollup({
      includeRoutes: true,
      includeServer: true,
    });
    const rollupLoaded = await rollupPlugin.load.call({}, FIXTURE);
    expect(rollupLoaded!.code).toContain("export * as routes from ");
    expect(rollupLoaded!.code).toContain("export * as server from ");
  });

  it("forwards extraProps and formatOverrides with baseDir in both plugins", async () => {
    const esbuildCache = await mkdtemp(path.join(tmpdir(), "cm-esbuild-opt-"));
    const rollupCache = await mkdtemp(path.join(tmpdir(), "cm-rollup-opt-"));
    const formatSpecDir = await mkdtemp(
      path.join(tmpdir(), "cm-plugin-format-"),
    );
    try {
      const taxCodePath = path.join(formatSpecDir, "TaxCode.ts");
      const specPath = path.join(formatSpecDir, "api.yaml");
      await writeFile(
        taxCodePath,
        'import { z } from "zod";\nexport const TaxCode = z.string();\n',
        "utf8",
      );
      await writeFile(
        specPath,
        [
          "openapi: 3.0.4",
          "info: { title: Options, version: 1.0.0 }",
          "paths: {}",
          "components:",
          "  schemas:",
          "    Person:",
          "      type: object",
          "      required: [taxCode]",
          "      properties:",
          "        taxCode:",
          "          type: string",
          "          format: tax-code",
        ].join("\n"),
        "utf8",
      );

      const esbuildPlugin = setupEsbuild({
        baseDir: formatSpecDir,
        cacheDir: esbuildCache,
        extraProps: "strict",
        formatOverrides: { "tax-code": "./TaxCode.ts#TaxCode" },
      });
      const esbuildResult = (await esbuildPlugin.load!({
        namespace: "apical-oas",
        path: specPath,
      })) as LoadResult;
      const esbuildSchemaPath = path.resolve(
        path.dirname(specPath),
        /from "([^"]+schemas\/index\.ts)"/.exec(esbuildResult.contents)![1]!,
      );
      const esbuildPerson = await readFile(
        path.join(path.dirname(esbuildSchemaPath), "Person.ts"),
        "utf8",
      );
      expect(esbuildPerson).toContain(".strict()");
      expect(esbuildPerson).toContain("TaxCode");

      const rollupPlugin = apicalOasRollup({
        baseDir: formatSpecDir,
        cacheDir: rollupCache,
        extraProps: "strict",
        formatOverrides: { "tax-code": "./TaxCode.ts#TaxCode" },
      });
      const rollupLoaded = await rollupPlugin.load.call({}, specPath);
      const rollupSchemaPath = path.resolve(
        path.dirname(specPath),
        /from "([^"]+schemas\/index\.ts)"/.exec(rollupLoaded!.code)![1]!,
      );
      const rollupPerson = await readFile(
        path.join(path.dirname(rollupSchemaPath), "Person.ts"),
        "utf8",
      );
      expect(rollupPerson).toContain(".strict()");
      expect(rollupPerson).toContain("TaxCode");
    } finally {
      await rm(esbuildCache, { recursive: true, force: true });
      await rm(rollupCache, { recursive: true, force: true });
      await rm(formatSpecDir, { recursive: true, force: true });
    }
  });

  it("inherits tsconfig.json options in both plugins, honors explicit overrides, and supports tsconfig: false", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "cm-plugin-tsconfig-"),
    );
    try {
      const customCache = path.join(projectDir, ".custom-cache");
      const taxCodePath = path.join(projectDir, "TaxCode.ts");
      const specPath = path.join(projectDir, "api.yaml");
      await writeFile(
        taxCodePath,
        'import { z } from "zod";\nexport const TaxCode = z.string();\n',
        "utf8",
      );
      await writeFile(
        specPath,
        [
          "openapi: 3.0.4",
          "info: { title: Inherit, version: 1.0.0 }",
          "paths:",
          "  /items:",
          "    get:",
          "      operationId: listItems",
          "      responses:",
          '        "200":',
          "          description: ok",
          "components:",
          "  schemas:",
          "    Person:",
          "      type: object",
          "      required: [taxCode]",
          "      properties:",
          "        taxCode:",
          "          type: string",
          "          format: tax-code",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        path.join(projectDir, "tsconfig.json"),
        JSON.stringify({
          contentMappers: [
            {
              extensions: [".yaml"],
              options: {
                cacheDir: "./.custom-cache",
                extraProps: "strict",
                formatOverrides: { "tax-code": "./TaxCode.ts#TaxCode" },
                includeRoutes: true,
                includeServer: true,
              },
              package: "@apical-ts/content-mapper",
            },
          ],
        }),
        "utf8",
      );
      await writeFile(
        path.join(projectDir, "tsconfig.custom.json"),
        JSON.stringify({
          contentMappers: [
            {
              extensions: [".yaml"],
              options: {
                extraProps: "loose",
                includeRoutes: true,
              },
              package: "@apical-ts/content-mapper",
            },
          ],
        }),
        "utf8",
      );

      const esbuildPlugin = setupEsbuild({ baseDir: projectDir });
      const esbuildResult = (await esbuildPlugin.load!({
        namespace: "apical-oas",
        path: specPath,
      })) as LoadResult;
      expect(esbuildResult.contents).toContain("export * as routes from ");
      expect(esbuildResult.contents).toContain("export * as server from ");
      expect(esbuildResult.contents).toContain(".custom-cache");
      const schemaMatch = /from "([^"]+schemas\/index\.ts)"/.exec(
        esbuildResult.contents,
      );
      const personTs = await readFile(
        path.join(
          path.dirname(path.resolve(path.dirname(specPath), schemaMatch![1]!)),
          "Person.ts",
        ),
        "utf8",
      );
      expect(personTs).toContain(".strict()");
      expect(personTs).toContain("TaxCode");

      const rollupPlugin = apicalOasRollup({
        baseDir: projectDir,
        extraProps: "loose",
        includeServer: false,
      });
      const rollupResult = await rollupPlugin.load.call({}, specPath);
      expect(rollupResult!.code).toContain("export * as routes from ");
      expect(rollupResult!.code).not.toContain("export * as server from ");
      const rollupMatch = /from "([^"]+schemas\/index\.ts)"/.exec(
        rollupResult!.code,
      );
      const rollupPerson = await readFile(
        path.join(
          path.dirname(path.resolve(path.dirname(specPath), rollupMatch![1]!)),
          "Person.ts",
        ),
        "utf8",
      );
      expect(rollupPerson).toContain(".loose()");

      const disabledPlugin = apicalOasRollup({
        baseDir: projectDir,
        tsconfig: false,
      });
      const disabledResult = await disabledPlugin.load.call({}, specPath);
      expect(disabledResult!.code).not.toContain("export * as routes from ");

      const customPlugin = apicalOasRollup({
        baseDir: projectDir,
        tsconfig: "./tsconfig.custom.json",
      });
      const customResult = await customPlugin.load.call({}, specPath);
      expect(customResult!.code).toContain("export * as routes from ");
      expect(customResult!.code).not.toContain("export * as server from ");
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});
