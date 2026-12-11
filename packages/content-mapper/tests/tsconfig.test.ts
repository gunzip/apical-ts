import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  extractApicalMapperEntry,
  findNearestTsconfig,
  isApicalMapperPackage,
  loadTsconfigMapperOptions,
  mergeWithTsconfigOptions,
  resolveTsconfigChain,
} from "../src/tsconfig.js";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "cm-tsconfig-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("findNearestTsconfig", () => {
  it("walks upward from nested directories to find tsconfig.json", async () => {
    const rootConfig = path.join(tempDir, "tsconfig.json");
    const nested = path.join(tempDir, "src", "features", "pets");
    await mkdir(nested, { recursive: true });
    await writeFile(rootConfig, "{}", "utf8");

    expect(findNearestTsconfig(nested)).toBe(rootConfig);
    expect(findNearestTsconfig(path.join(nested, "app.ts"))).toBe(rootConfig);
  });

  it("stops before traversing node_modules", async () => {
    await writeFile(path.join(tempDir, "tsconfig.json"), "{}", "utf8");
    const insideNm = path.join(tempDir, "node_modules", "pkg", "src");
    await mkdir(insideNm, { recursive: true });

    expect(findNearestTsconfig(insideNm)).toBeUndefined();
  });
});

describe("resolveTsconfigChain & extractApicalMapperEntry", () => {
  it("resolves single and array extends chains with child overrides", async () => {
    const baseA = path.join(tempDir, "tsconfig.a.json");
    const baseB = path.join(tempDir, "tsconfig.b.json");
    const child = path.join(tempDir, "tsconfig.json");

    await writeFile(
      baseA,
      JSON.stringify({
        compilerOptions: { strict: true, target: "es2022" },
        contentMappers: [
          {
            extensions: [".yaml"],
            options: { extraProps: "loose" },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      baseB,
      JSON.stringify({
        compilerOptions: { target: "esnext" },
        contentMappers: [
          {
            extensions: [".yaml", ".yml"],
            options: { extraProps: "strict", includeRoutes: true },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      child,
      `{
        // child config
        "extends": ["./tsconfig.a", "./tsconfig.b.json"],
        "compilerOptions": { "noEmit": true },
      }`,
      "utf8",
    );

    const resolved = resolveTsconfigChain(child);
    expect(resolved.compilerOptions).toEqual({
      noEmit: true,
      strict: true,
      target: "esnext",
    });
    expect(resolved.contentMappersSourcePath).toBe(baseB);
    expect(resolved.extendsChain).toEqual([baseA, baseB, child]);

    const entry = extractApicalMapperEntry(
      resolved.contentMappers,
      resolved.contentMappersSourcePath,
    );
    expect(entry?.options).toEqual({
      extraProps: "strict",
      includeRoutes: true,
    });
  });

  it("lets child contentMappers replace inherited parent contentMappers", async () => {
    const parent = path.join(tempDir, "tsconfig.base.json");
    const child = path.join(tempDir, "tsconfig.json");

    await writeFile(
      parent,
      JSON.stringify({
        contentMappers: [
          {
            extensions: [".yaml"],
            options: { extraProps: "strict" },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      child,
      JSON.stringify({
        contentMappers: [{ extensions: [".vue"], package: "vize" }],
        extends: "./tsconfig.base.json",
      }),
      "utf8",
    );

    const resolved = resolveTsconfigChain(child);
    expect(
      extractApicalMapperEntry(
        resolved.contentMappers,
        resolved.contentMappersSourcePath,
      ),
    ).toBeUndefined();
  });

  it("recognizes package '.' inside @apical-ts/content-mapper/tsconfig preset", async () => {
    const nmScope = path.join(tempDir, "node_modules", "@apical-ts");
    await mkdir(nmScope, { recursive: true });
    await symlink(PACKAGE_ROOT, path.join(nmScope, "content-mapper"));

    const appConfig = path.join(tempDir, "tsconfig.json");
    await writeFile(
      appConfig,
      JSON.stringify({
        extends: "@apical-ts/content-mapper/tsconfig",
      }),
      "utf8",
    );

    const resolved = resolveTsconfigChain(appConfig);
    expect(resolved.compilerOptions).toEqual({
      allowImportingTsExtensions: true,
      noEmit: true,
    });
    expect(isApicalMapperPackage(".", resolved.contentMappersSourcePath)).toBe(
      true,
    );
    expect(
      extractApicalMapperEntry(
        resolved.contentMappers,
        resolved.contentMappersSourcePath,
      ),
    ).toBeDefined();
  });

  it("detects circular extends chains", async () => {
    const a = path.join(tempDir, "a.json");
    const b = path.join(tempDir, "b.json");
    await writeFile(a, JSON.stringify({ extends: "./b.json" }), "utf8");
    await writeFile(b, JSON.stringify({ extends: "./a.json" }), "utf8");

    expect(() => resolveTsconfigChain(a)).toThrow(/Circular tsconfig extends/);
  });
});

describe("loadTsconfigMapperOptions & mergeWithTsconfigOptions", () => {
  it("loads options and resolves relative cacheDir and formatOverrides against tsconfig directory", async () => {
    const tsconfigPath = path.join(tempDir, "tsconfig.json");
    const subDir = path.join(tempDir, "src", "nested");
    await mkdir(subDir, { recursive: true });
    await writeFile(
      tsconfigPath,
      `{
        // JSONC allowed
        "compilerOptions": { "allowImportingTsExtensions": true, "noEmit": true },
        "contentMappers": [
          {
            "package": "@apical-ts/content-mapper",
            "extensions": [".yaml", ".yml"],
            "options": {
              "cacheDir": "./.cache/apical",
              "extraProps": "strict",
              "formatOverrides": {
                "tax-code": "./src/TaxCode.ts#TaxCode",
                "uuid": "@acme/schemas#UuidSchema"
              },
              "includeRoutes": true,
              "includeServer": true
            }
          }
        ],
      }`,
      "utf8",
    );

    const loaded = loadTsconfigMapperOptions({ baseDir: subDir });
    expect(loaded).toEqual({
      baseDir: tempDir,
      cacheDir: path.join(tempDir, ".cache", "apical"),
      extraProps: "strict",
      formatOverrides: [
        {
          format: "tax-code",
          import: {
            kind: "path",
            path: path.join(tempDir, "src", "TaxCode.ts"),
          },
          importName: "TaxCode",
        },
        {
          format: "uuid",
          import: { kind: "module", specifier: "@acme/schemas" },
          importName: "UuidSchema",
        },
      ],
      includeRoutes: true,
      includeServer: true,
      tsconfigPath,
    });
  });

  it("supports solution-style tsconfig with files: [] and references", async () => {
    const appDir = path.join(tempDir, "apps", "web");
    await mkdir(appDir, { recursive: true });
    const appTsconfig = path.join(appDir, "tsconfig.json");
    await writeFile(
      appTsconfig,
      JSON.stringify({
        contentMappers: [
          {
            extensions: [".yaml"],
            options: { extraProps: "strict" },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [{ path: "./apps/web" }],
      }),
      "utf8",
    );

    const loaded = loadTsconfigMapperOptions({ baseDir: tempDir });
    expect(loaded).toEqual({
      baseDir: appDir,
      extraProps: "strict",
      tsconfigPath: appTsconfig,
    });
  });

  it("returns undefined for ambiguous solution-style references with differing options", async () => {
    const a = path.join(tempDir, "tsconfig.a.json");
    const b = path.join(tempDir, "tsconfig.b.json");
    await writeFile(
      a,
      JSON.stringify({
        contentMappers: [
          {
            extensions: [".yaml"],
            options: { extraProps: "strict" },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      b,
      JSON.stringify({
        contentMappers: [
          {
            extensions: [".yaml"],
            options: { extraProps: "loose" },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [
          { path: "./tsconfig.a.json" },
          { path: "./tsconfig.b.json" },
        ],
      }),
      "utf8",
    );

    expect(loadTsconfigMapperOptions({ baseDir: tempDir })).toBeUndefined();
  });

  it("respects tsconfig: false and throws on missing explicit tsconfig path", async () => {
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        contentMappers: [
          {
            extensions: [".yaml"],
            options: { extraProps: "strict" },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );

    expect(
      loadTsconfigMapperOptions({ baseDir: tempDir, tsconfig: false }),
    ).toBeUndefined();
    expect(() =>
      loadTsconfigMapperOptions({
        baseDir: tempDir,
        tsconfig: "./missing.json",
      }),
    ).toThrow(/Configured tsconfig file not found/);
  });

  it("silently returns undefined when auto-discovered tsconfig is invalid JSONC", async () => {
    await writeFile(path.join(tempDir, "tsconfig.json"), "{ invalid", "utf8");
    expect(loadTsconfigMapperOptions({ baseDir: tempDir })).toBeUndefined();
  });

  it("lets explicit options override tsconfig options with distinct path resolution bases", async () => {
    const projectRoot = path.join(tempDir, "project");
    const subRoot = path.join(projectRoot, "sub");
    await mkdir(subRoot, { recursive: true });
    await writeFile(
      path.join(projectRoot, "tsconfig.json"),
      JSON.stringify({
        contentMappers: [
          {
            extensions: [".yaml"],
            options: {
              cacheDir: "./.tsconfig-cache",
              extraProps: "strict",
              formatOverrides: { a: "./src/A.ts#A" },
              includeRoutes: true,
            },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );

    const inherited = mergeWithTsconfigOptions({}, projectRoot);
    expect(inherited).toEqual({
      baseDir: projectRoot,
      cacheDir: path.join(projectRoot, ".tsconfig-cache"),
      extraProps: "strict",
      formatOverrides: [
        {
          format: "a",
          import: { kind: "path", path: path.join(projectRoot, "src", "A.ts") },
          importName: "A",
        },
      ],
      includeRoutes: true,
    });

    const overridden = mergeWithTsconfigOptions({
      baseDir: subRoot,
      cacheDir: "./.override-cache",
      extraProps: "loose",
      formatOverrides: { b: "./B.ts#B" },
      includeServer: true,
      tsconfig: "../tsconfig.json",
    });
    expect(overridden).toEqual({
      baseDir: subRoot,
      cacheDir: path.join(subRoot, ".override-cache"),
      extraProps: "loose",
      formatOverrides: [
        {
          format: "b",
          import: { kind: "path", path: path.join(subRoot, "B.ts") },
          importName: "B",
        },
      ],
      includeRoutes: true,
      includeServer: true,
    });
  });
});
