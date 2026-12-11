import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hookMocks = vi.hoisted(() => ({
  onBuild: undefined as (() => void) | undefined,
}));

vi.mock("../src/generator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/generator.js")>();
  return {
    ...actual,
    buildVirtualModule: async (
      specPath: string,
      options?: Parameters<typeof actual.buildVirtualModule>[1],
    ) => {
      hookMocks.onBuild?.();
      return actual.buildVirtualModule(specPath, options);
    },
  };
});

import { initialize, load, resolve } from "../src/hook.js";
import { OptionValidationError } from "../src/options.js";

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
  initialize(undefined);
  hookMocks.onBuild = undefined;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  await rm(cacheDir, { recursive: true, force: true });
});

describe("resolve", () => {
  it("turns a relative OpenAPI spec import into a module URL", async () => {
    const parentURL = pathToFileURL(
      path.join(import.meta.dirname, "fixtures", "main.ts"),
    ).href;
    const result = await resolve("./mini.yaml", { parentURL }, nextResolve);

    expect(result).toEqual({
      format: "module",
      shortCircuit: true,
      url: pathToFileURL(FIXTURE).href,
    });
    expect(nextResolve).not.toHaveBeenCalled();
  });

  it("passes non-OpenAPI YAML files through to the default resolver", async () => {
    const configPath = path.join(cacheDir, "config.yaml");
    await writeFile(configPath, "port: 3000\n", "utf8");
    const parentURL = pathToFileURL(path.join(cacheDir, "main.ts")).href;

    const result = await resolve("./config.yaml", { parentURL }, nextResolve);

    expect(result.url).toBe("resolved:./config.yaml");
    expect(nextResolve).toHaveBeenCalledWith("./config.yaml", { parentURL });
  });

  it("reports YAML syntax errors for an OpenAPI spec during resolution", async () => {
    const specPath = path.join(cacheDir, "broken.yaml");
    await writeFile(specPath, "openapi: 3.0.4\npaths: [\n", "utf8");
    const parentURL = pathToFileURL(path.join(cacheDir, "main.ts")).href;

    await expect(
      resolve("./broken.yaml", { parentURL }, nextResolve),
    ).rejects.toThrow(/unexpected end|flow/i);
    expect(nextResolve).not.toHaveBeenCalled();
  });

  it("leaves missing YAML files to the default resolver", async () => {
    const parentURL = pathToFileURL(path.join(cacheDir, "main.ts")).href;

    await resolve("./missing.yaml", { parentURL }, nextResolve);

    expect(nextResolve).toHaveBeenCalled();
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

  it("delegates non-file specifiers to the default resolver", async () => {
    const parentURL = pathToFileURL(path.join(cacheDir, "main.ts")).href;

    await resolve(
      "https://example.com/petstore.yaml",
      { parentURL },
      nextResolve,
    );

    expect(nextResolve).toHaveBeenCalledWith(
      "https://example.com/petstore.yaml",
      { parentURL },
    );
  });

  it("delegates bare package specifiers and subpath imports even when a local file has the same path", async () => {
    const shadowedDir = path.join(cacheDir, "acme");
    await mkdir(shadowedDir, { recursive: true });
    await writeFile(
      path.join(shadowedDir, "mini.yaml"),
      "openapi: 3.0.4\ninfo:\n  title: Shadow\n  version: 1.0.0\npaths: {}\n",
      "utf8",
    );
    const parentURL = pathToFileURL(path.join(cacheDir, "main.ts")).href;

    const bareResult = await resolve(
      "acme/mini.yaml",
      { parentURL },
      nextResolve,
    );
    expect(bareResult.url).toBe("resolved:acme/mini.yaml");
    expect(nextResolve).toHaveBeenCalledWith("acme/mini.yaml", { parentURL });

    const subpathResult = await resolve(
      "#specs/mini.yaml",
      { parentURL },
      nextResolve,
    );
    expect(subpathResult.url).toBe("resolved:#specs/mini.yaml");
    expect(nextResolve).toHaveBeenCalledWith("#specs/mini.yaml", { parentURL });
  });

  it("resolves an absolute OpenAPI spec path via pathToFileURL", async () => {
    const hashDir = path.join(cacheDir, "dir#1");
    await mkdir(hashDir, { recursive: true });
    const specPath = path.join(hashDir, "mini.yaml");
    await writeFile(
      specPath,
      "openapi: 3.0.4\ninfo:\n  title: Abs\n  version: 1.0.0\npaths: {}\n",
      "utf8",
    );
    const parentURL = pathToFileURL(path.join(cacheDir, "main.ts")).href;

    const result = await resolve(specPath, { parentURL }, nextResolve);

    expect(result).toEqual({
      format: "module",
      shortCircuit: true,
      url: pathToFileURL(specPath).href,
    });
    expect(nextResolve).not.toHaveBeenCalled();
  });
});

describe("load", () => {
  it("serves the generated client for an OpenAPI spec URL", async () => {
    const result = await load(pathToFileURL(FIXTURE).href, undefined, nextLoad);

    expect(result.format).toBe("module");
    expect(result.shortCircuit).toBe(true);
    const source = result.source as string;
    expect(source).toContain('export * from "');
    expect(source).toContain("client/index.ts");
    expect(nextLoad).not.toHaveBeenCalled();
  });

  it("passes non-OpenAPI YAML files through to the default loader", async () => {
    const configPath = path.join(cacheDir, "config.yaml");
    await writeFile(configPath, "port: 3000\n", "utf8");
    const url = pathToFileURL(configPath).href;

    const result = await load(url, undefined, nextLoad);

    expect(result.source).toBe(`loaded:${url}`);
    expect(nextLoad).toHaveBeenCalled();
  });

  it("leaves other files to the default loader", async () => {
    const url = pathToFileURL(
      path.join(import.meta.dirname, "fixtures", "not-a-spec.txt"),
    ).href;

    const result = await load(url, undefined, nextLoad);

    expect(result.source).toBe(`loaded:${url}`);
    expect(nextLoad).toHaveBeenCalled();
  });

  it("passes query-suffixed YAML URLs through to the default loader", async () => {
    const url = `${pathToFileURL(FIXTURE).href}?raw`;

    const result = await load(url, undefined, nextLoad);

    expect(result.source).toBe(`loaded:${url}`);
    expect(nextLoad).toHaveBeenCalledWith(url, undefined);
  });

  it("redirects craft stdout progress to stderr on cold cache", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const originalWrite = process.stdout.write;
    hookMocks.onBuild = () => {
      process.stdout.write("generating...\n");
    };

    await load(pathToFileURL(FIXTURE).href, undefined, nextLoad);

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith("generating...\n");
    expect(process.stdout.write).toBe(originalWrite);
  });

  it("forwards options configured via initialize", async () => {
    initialize({ extraProps: "strict" });

    const result = await load(pathToFileURL(FIXTURE).href, undefined, nextLoad);
    const schemaPath = path.resolve(
      path.dirname(FIXTURE),
      /from "([^"]+schemas\/index\.ts)"/.exec(result.source as string)![1]!,
    );

    expect(
      await readFile(path.join(path.dirname(schemaPath), "Thing.ts"), "utf8"),
    ).toContain(".strict()");
  });

  it("forwards include flags configured via initialize", async () => {
    initialize({ includeRoutes: true, includeServer: true });

    const result = await load(pathToFileURL(FIXTURE).href, undefined, nextLoad);

    expect(result.source as string).toContain("export * as routes from ");
    expect(result.source as string).toContain("export * as server from ");
  });

  it("rejects path overrides that Node would read as URL syntax", async () => {
    initialize({ formatOverrides: { TaxCode: "./src/Tax#Code.ts#TaxCode" } });

    const failure = load(pathToFileURL(FIXTURE).href, undefined, nextLoad);

    await expect(failure).rejects.toBeInstanceOf(OptionValidationError);
    await expect(failure).rejects.toThrow(/Tax#Code\.ts/);
    expect(nextLoad).not.toHaveBeenCalled();
  });

  it("inherits options from tsconfig.json and honors explicit overrides and tsconfig: false", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "cm-hook-tsconfig-"));
    try {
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
          "info: { title: HookTsconfig, version: 1.0.0 }",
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
                cacheDir: "./.hook-cache",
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
        path.join(projectDir, "tsconfig.alt.json"),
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

      initialize({ baseDir: projectDir });
      const inherited = await load(
        pathToFileURL(specPath).href,
        undefined,
        nextLoad,
      );
      const inheritedSource = inherited.source as string;
      expect(inheritedSource).toContain("export * as routes from ");
      expect(inheritedSource).toContain("export * as server from ");
      expect(inheritedSource).toContain(".hook-cache");
      const schemaMatch = /from "([^"]+schemas\/index\.ts)"/.exec(
        inheritedSource,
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

      initialize({
        baseDir: projectDir,
        extraProps: "loose",
        includeServer: false,
      });
      const overridden = await load(
        pathToFileURL(specPath).href,
        undefined,
        nextLoad,
      );
      expect(overridden.source as string).toContain("export * as routes from ");
      expect(overridden.source as string).not.toContain(
        "export * as server from ",
      );

      initialize({ baseDir: projectDir, tsconfig: false });
      const disabled = await load(
        pathToFileURL(specPath).href,
        undefined,
        nextLoad,
      );
      expect(disabled.source as string).not.toContain(
        "export * as routes from ",
      );

      initialize({ baseDir: projectDir, tsconfig: "./tsconfig.alt.json" });
      const custom = await load(
        pathToFileURL(specPath).href,
        undefined,
        nextLoad,
      );
      expect(custom.source as string).toContain("export * as routes from ");
      expect(custom.source as string).not.toContain("export * as server from ");
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});
