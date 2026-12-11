import { existsSync, rmSync, statSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  realpath,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isProcessAlive } from "../src/cache-lock.js";
import { buildFacade } from "../src/facade.js";
import {
  buildVirtualModule,
  buildVirtualModuleWithDeps,
  cacheKey,
  craftVersion,
  defaultCacheRoot,
  ensureGenerated,
  resolveCraftEntry,
  withStdoutSuppressed,
  type GenerateFn,
  type GenerateInput,
} from "../src/generator.js";
import {
  normalizeGeneratorOptions,
  OptionValidationError,
} from "../src/options.js";
import { moduleSpecifier } from "../src/spec.js";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "mini.yaml");

const temporaryDirectories: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "content-mapper-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function specFile(directory: string, content: string): Promise<string> {
  const target = path.join(directory, "spec.yaml");
  await writeFile(target, content, "utf8");
  return target;
}

function findExternalNodeModulesForTest(
  cacheDir: string,
  baseDir: string = process.cwd(),
): string | undefined {
  let directory = path.resolve(baseDir);
  let fallback: string | undefined;
  let nodeModulesDir: string | undefined;
  for (;;) {
    const candidate = path.join(directory, "node_modules");
    try {
      if (statSync(candidate).isDirectory()) {
        fallback ??= candidate;
        if (existsSync(path.join(candidate, "zod"))) {
          nodeModulesDir = candidate;
          break;
        }
      }
    } catch {
      // Continue walking toward the filesystem root.
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      nodeModulesDir = fallback;
      break;
    }
    directory = parent;
  }
  if (!nodeModulesDir) {
    return undefined;
  }
  const projectRoot = path.dirname(nodeModulesDir);
  const resolvedCacheRoot = path.resolve(cacheDir);
  const relative = path.relative(projectRoot, resolvedCacheRoot);
  if (
    resolvedCacheRoot === projectRoot ||
    (relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  ) {
    return undefined;
  }
  return path.resolve(nodeModulesDir);
}

/** Cache directory `ensureGenerated` uses for `specPath` with default options. */
function cacheDirFor(
  cacheDir: string,
  specPath: string,
  content = "openapi: 3.0.4\n",
  baseDir: string = process.cwd(),
): string {
  return path.join(
    cacheDir,
    cacheKey(
      content,
      craftVersion(),
      [],
      undefined,
      path.resolve(specPath),
      findExternalNodeModulesForTest(cacheDir, baseDir),
    ),
  );
}

function fakeGenerate(): GenerateFn & { calls: string[] } {
  const calls: string[] = [];
  return Object.assign(
    async (options: GenerateInput) => {
      calls.push(options.output);
      await mkdir(options.output, { recursive: true });
      await writeFile(
        path.join(options.output, "client.ts"),
        "export const generated = true;\n",
        "utf8",
      );
    },
    { calls },
  );
}

/** Writes a client module tree that the facade can re-export. */
function fakeClientGenerate(): GenerateFn {
  return async (options: GenerateInput) => {
    const directory = path.join(options.output, "client");
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "index.ts"),
      "export const generated = true;\n",
      "utf8",
    );
    await writeFile(
      path.join(directory, "getPets.ts"),
      "export const getPets = true;\n",
      "utf8",
    );
  };
}

/** Ages every reader lease, proving liveness no longer depends on its mtime. */
async function expireLeases(cacheRoot: string): Promise<void> {
  const readers = path.join(cacheRoot, ".readers");
  const past = new Date(Date.now() - 60 * 60 * 1000);
  for (const entry of await readdir(readers)) {
    await utimes(path.join(readers, entry), past, past);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("cacheKey", () => {
  it("changes with the spec content", () => {
    expect(cacheKey("a")).not.toBe(cacheKey("b"));
  });

  it("changes with the apical-ts version, so upgrades regenerate", () => {
    expect(cacheKey("a", "1.0.0")).not.toBe(cacheKey("a", "1.1.0"));
  });

  it("is stable for the same input", () => {
    expect(cacheKey("a", "1.0.0")).toBe(cacheKey("a", "1.0.0"));
  });

  it("changes with the resolved spec path, so identical specs never share a cache directory", () => {
    expect(cacheKey("a", "1.0.0", [], undefined, "/app/one.yaml")).not.toBe(
      cacheKey("a", "1.0.0", [], undefined, "/app/two.yaml"),
    );
    expect(cacheKey("a", "1.0.0", [], undefined, "/app/one.yaml")).toBe(
      cacheKey("a", "1.0.0", [], undefined, "/app/one.yaml"),
    );
  });

  it("changes when a referenced $ref file changes or appears", () => {
    const missing = cacheKey("a", "1.0.0", [
      { content: null, relativePath: "pet.yaml" },
    ]);
    const present = cacheKey("a", "1.0.0", [
      { content: Buffer.from("missing"), relativePath: "pet.yaml" },
    ]);
    const edited = cacheKey("a", "1.0.0", [
      { content: Buffer.from("type: string"), relativePath: "pet.yaml" },
    ]);

    expect(missing).not.toBe(present);
    expect(present).not.toBe(edited);
  });

  it("changes with generator options and stays independent of override order", () => {
    const stripDefault = cacheKey("a", "1.0.0");
    const stripExplicit = cacheKey(
      "a",
      "1.0.0",
      [],
      normalizeGeneratorOptions({ extraProps: "strip" }),
    );
    const strict = cacheKey(
      "a",
      "1.0.0",
      [],
      normalizeGeneratorOptions({ extraProps: "strict" }),
    );
    const loose = cacheKey(
      "a",
      "1.0.0",
      [],
      normalizeGeneratorOptions({ extraProps: "loose" }),
    );
    const overridesA = cacheKey(
      "a",
      "1.0.0",
      [],
      normalizeGeneratorOptions({
        formatOverrides: { b: "@acme/b#B", a: "@acme/a#A" },
      }),
    );
    const overridesB = cacheKey(
      "a",
      "1.0.0",
      [],
      normalizeGeneratorOptions({
        formatOverrides: { a: "@acme/a#A", b: "@acme/b#B" },
      }),
    );

    expect(stripExplicit).toBe(stripDefault);
    expect(strict).not.toBe(stripDefault);
    expect(loose).not.toBe(stripDefault);
    expect(strict).not.toBe(loose);
    expect(overridesA).toBe(overridesB);
    expect(overridesA).not.toBe(stripDefault);
  });

  it("changes when server or route generation is requested", () => {
    const base = cacheKey("a", "1.0.0");
    const withRoutes = cacheKey(
      "a",
      "1.0.0",
      [],
      normalizeGeneratorOptions({ includeRoutes: true }),
    );
    const withServer = cacheKey(
      "a",
      "1.0.0",
      [],
      normalizeGeneratorOptions({ includeServer: true }),
    );

    expect(withRoutes).not.toBe(base);
    expect(withServer).not.toBe(base);
    expect(withRoutes).not.toBe(withServer);
  });

  it("changes with the linked node_modules directory for external caches", () => {
    const a = cacheKey(
      "a",
      "1.0.0",
      [],
      undefined,
      "/specs/api.yaml",
      "/app-a/node_modules",
    );
    const b = cacheKey(
      "a",
      "1.0.0",
      [],
      undefined,
      "/specs/api.yaml",
      "/app-b/node_modules",
    );
    const local = cacheKey("a", "1.0.0", [], undefined, "/specs/api.yaml");

    expect(a).not.toBe(b);
    expect(a).not.toBe(local);
  });
});

describe("isProcessAlive", () => {
  it("recognizes the current process and rejects invalid PIDs", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
  });
});

describe("defaultCacheRoot", () => {
  it("puts the cache next to a project-local spec", () => {
    vi.stubEnv("APICAL_CACHE_DIR", "");

    expect(defaultCacheRoot("/app/specs/petstore.yaml", "/app")).toBe(
      "/app/specs/.apical",
    );
  });

  it("uses the project cache for a spec outside the project", () => {
    vi.stubEnv("APICAL_CACHE_DIR", "");

    expect(defaultCacheRoot("/work/specs/api.yaml", "/work/app")).toBe(
      path.resolve("/work/app", ".apical"),
    );
  });

  it("honours APICAL_CACHE_DIR and resolves relative overrides from baseDir", () => {
    vi.stubEnv("APICAL_CACHE_DIR", "/tmp/apical-cache");

    expect(defaultCacheRoot("/app/specs/petstore.yaml", "/app")).toBe(
      "/tmp/apical-cache",
    );

    vi.stubEnv("APICAL_CACHE_DIR", "./.cache/apical");

    expect(defaultCacheRoot("/app/specs/petstore.yaml", "/project/root")).toBe(
      path.resolve("/project/root", "./.cache/apical"),
    );
  });

  it("moves the cache out of node_modules for a spec from an installed package", () => {
    vi.stubEnv("APICAL_CACHE_DIR", "");

    expect(
      defaultCacheRoot("/app/node_modules/@acme/api/openapi.yaml", "/app"),
    ).toBe(path.resolve("/app", ".apical"));
  });

  it("keeps an explicit cacheDir for a spec that lives under node_modules", () => {
    vi.stubEnv("APICAL_CACHE_DIR", "/tmp/apical-cache");

    expect(
      defaultCacheRoot("/app/node_modules/@acme/api/openapi.yaml", "/app"),
    ).toBe("/tmp/apical-cache");
  });

  it("explains how to move the cache when baseDir is under node_modules too", () => {
    vi.stubEnv("APICAL_CACHE_DIR", "");

    expect(() =>
      defaultCacheRoot(
        "/app/node_modules/@acme/api/openapi.yaml",
        "/app/node_modules/@acme",
      ),
    ).toThrow(/cacheDir[\s\S]*APICAL_CACHE_DIR/);
  });
});

describe("ensureGenerated", () => {
  it("generates a client once and marks the directory complete", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const generate = fakeGenerate();

    const outDir = await ensureGenerated(spec, {
      cacheDir: directory,
      generate,
    });

    expect(generate.calls).toEqual([expect.stringContaining(".staging-")]);
    expect(await readFile(path.join(outDir, "client.ts"), "utf8")).toContain(
      "generated = true",
    );
    await expect(stat(path.join(outDir, ".complete"))).resolves.toBeTruthy();
  });

  it("reuses the previous generation", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const generate = fakeGenerate();

    const first = await ensureGenerated(spec, {
      cacheDir: directory,
      generate,
    });
    const second = await ensureGenerated(spec, {
      cacheDir: directory,
      generate,
    });

    expect(second).toBe(first);
    expect(generate.calls).toHaveLength(1);
  });

  it("regenerates when the spec changes", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const generate = fakeGenerate();

    const first = await ensureGenerated(spec, {
      cacheDir: directory,
      generate,
    });
    await writeFile(spec, "openapi: 3.0.4\n# edited\n", "utf8");
    const second = await ensureGenerated(spec, {
      cacheDir: directory,
      generate,
    });

    expect(second).not.toBe(first);
    expect(generate.calls).toHaveLength(2);
  });

  it("shares one generation between concurrent callers", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const generate = fakeGenerate();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        ensureGenerated(spec, { cacheDir: directory, generate }),
      ),
    );

    expect(new Set(results).size).toBe(1);
    expect(generate.calls).toHaveLength(1);
  });

  it("regenerates a revision whose completion marker names another key", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const expected = cacheDirFor(cacheDir, spec, "openapi: 3.0.4\n");
    await mkdir(path.dirname(expected), { recursive: true });
    await mkdir(expected, { recursive: true });
    await writeFile(
      path.join(expected, ".complete"),
      JSON.stringify({ createdAt: Date.now(), key: "0".repeat(16), spec }),
      "utf8",
    );
    const generate = vi.fn(fakeClientGenerate());

    const result = await ensureGenerated(spec, { cacheDir, generate });

    expect(result).toBe(expected);
    expect(generate).toHaveBeenCalledTimes(1);
    const marker = JSON.parse(
      await readFile(path.join(expected, ".complete"), "utf8"),
    ) as { key?: string };
    expect(marker.key).toBe(path.basename(expected));
  });

  it("makes a caller that joined an in-flight run re-derive the key", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n# v1\n");
    const fresh = cacheDirFor(cacheDir, spec, "openapi: 3.0.4\n# v2\n");
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;

    const generate: GenerateFn = async (options: GenerateInput) => {
      calls += 1;
      await fakeClientGenerate()(options);
      if (calls === 1) {
        // Hold the first attempt until the joiner has queued on it, then move
        // the inputs so that attempt can no longer be published under its key.
        await held;
        await writeFile(spec, "openapi: 3.0.4\n# v2\n", "utf8");
      }
    };

    const first = ensureGenerated(spec, {
      cacheDir,
      generate,
      pruneGraceMs: 0,
    });
    await vi.waitFor(() => {
      expect(calls).toBe(1);
    });
    const joiner = ensureGenerated(spec, {
      cacheDir,
      generate,
      pruneGraceMs: 0,
    });
    await delay(20);
    release();

    const [firstResult, joinerResult] = await Promise.all([first, joiner]);

    expect(firstResult).toBe(fresh);
    expect(joinerResult).toBe(fresh);
    expect(calls).toBe(2);
  });

  it("leaves no cache entry behind when generation fails", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const generate = vi
      .fn<GenerateFn>()
      .mockRejectedValueOnce(new Error("invalid spec"))
      .mockImplementation(async ({ output }) => {
        await mkdir(output, { recursive: true });
      });

    await expect(
      ensureGenerated(spec, { cacheDir: directory, generate }),
    ).rejects.toThrow("invalid spec");

    const entries = await readdir(directory);
    expect(entries.filter((entry) => entry !== "spec.yaml")).toEqual([]);

    await ensureGenerated(spec, { cacheDir: directory, generate });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("clears staging and orphaned directories left by an interrupted run", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const key = cacheKey("openapi: 3.0.4\n");
    const stale = path.join(directory, `${key}.staging-42-1`);
    const staleOrphaned = path.join(directory, `${key}.orphaned-42-1-deadbeef`);
    await mkdir(stale, { recursive: true });
    await mkdir(staleOrphaned, { recursive: true });

    await ensureGenerated(spec, {
      cacheDir: directory,
      generate: fakeGenerate(),
    });

    await expect(stat(stale)).rejects.toThrow();
    await expect(stat(staleOrphaned)).rejects.toThrow();
  });

  it("clears stale staging, orphaned and recover-lock entries from other spec hashes without touching unrelated files", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const otherKey = "0123456789abcdef";
    const staleStaging = path.join(cacheDir, `${otherKey}.staging-42-1`);
    const staleOrphaned = path.join(
      cacheDir,
      `${otherKey}.orphaned-42-1-deadbeef`,
    );
    const staleLock = path.join(cacheDir, `${otherKey}.recover-lock`);
    const unrelatedFile = path.join(cacheDir, "notes.txt");
    const unrelatedDir = path.join(cacheDir, "not-a-hash.staging-42-1");

    await mkdir(staleStaging, { recursive: true });
    await mkdir(staleOrphaned, { recursive: true });
    await mkdir(staleLock, { recursive: true });
    const staleTime = new Date(Date.now() - 11 * 60 * 1000);
    await utimes(staleLock, staleTime, staleTime);
    await writeFile(unrelatedFile, "keep me", "utf8");
    await mkdir(unrelatedDir, { recursive: true });

    await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
    });

    await expect(stat(staleStaging)).rejects.toThrow();
    await expect(stat(staleOrphaned)).rejects.toThrow();
    await expect(stat(staleLock)).rejects.toThrow();
    await expect(stat(unrelatedFile)).resolves.toBeTruthy();
    await expect(stat(unrelatedDir)).resolves.toBeTruthy();
  });

  it("preserves active staging directories owned by a live concurrent process", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const liveStaging = path.join(
      directory,
      `${cacheKey("openapi: 3.0.4\n")}.staging-98765-${Date.now()}-abcd1234`,
    );
    const deadStaging = path.join(
      directory,
      `${cacheKey("openapi: 3.0.4\n")}.staging-11111-${Date.now()}-deadbeef`,
    );
    await mkdir(liveStaging, { recursive: true });
    await mkdir(deadStaging, { recursive: true });

    await ensureGenerated(spec, {
      cacheDir: directory,
      generate: fakeGenerate(),
      isProcessAlive: (pid) => pid === 98765,
    });

    await expect(stat(liveStaging)).resolves.toBeTruthy();
    await expect(stat(deadStaging)).rejects.toThrow();
  });

  it("does not clobber a cache completed by a concurrent process mid-generation", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const outDir = cacheDirFor(directory, spec);

    const result = await ensureGenerated(spec, {
      cacheDir: directory,
      generate: async (options) => {
        // Simulate another process finishing and publishing `outDir` while this
        // process is still generating into its staging directory.
        await mkdir(outDir, { recursive: true });
        await writeFile(path.join(outDir, "winner.txt"), "from-other", "utf8");
        await writeFile(path.join(outDir, ".complete"), "", "utf8");

        await mkdir(options.output, { recursive: true });
        await writeFile(
          path.join(options.output, "winner.txt"),
          "from-this",
          "utf8",
        );
      },
    });

    expect(result).toBe(outDir);
    expect(await readFile(path.join(outDir, "winner.txt"), "utf8")).toBe(
      "from-other",
    );
    await expect(stat(path.join(outDir, ".complete"))).resolves.toBeTruthy();
  });

  it("replaces an incomplete cache directory lacking the completion marker", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const outDir = cacheDirFor(directory, spec);
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "partial.txt"), "broken", "utf8");

    const result = await ensureGenerated(spec, {
      cacheDir: directory,
      generate: fakeGenerate(),
    });

    expect(result).toBe(outDir);
    await expect(stat(path.join(outDir, "partial.txt"))).rejects.toThrow();
    await expect(stat(path.join(outDir, ".complete"))).resolves.toBeTruthy();
  });

  it("reclaims a stale recovery lock encountered during publish", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const outDir = cacheDirFor(directory, spec);
    const lockDir = `${outDir}.recover-lock`;
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "partial.txt"), "broken", "utf8");

    const result = await ensureGenerated(spec, {
      cacheDir: directory,
      generate: async (options) => {
        await mkdir(lockDir, { recursive: true });
        const staleTime = new Date(Date.now() - 11 * 60 * 1000);
        await utimes(lockDir, staleTime, staleTime);
        await mkdir(options.output, { recursive: true });
        await writeFile(path.join(options.output, "client.ts"), "ok\n", "utf8");
      },
    });

    expect(result).toBe(outDir);
    await expect(stat(lockDir)).rejects.toThrow();
    await expect(stat(path.join(outDir, ".complete"))).resolves.toBeTruthy();
  });

  it("returns an absolute directory even when given a relative spec path", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const relativeSpec = path.relative(process.cwd(), spec);

    const outDir = await ensureGenerated(relativeSpec, {
      baseDir: directory,
      generate: fakeGenerate(),
    });

    expect(path.isAbsolute(outDir)).toBe(true);
    expect(outDir.startsWith(path.join(directory, ".apical"))).toBe(true);
  });

  it("regenerates when an external $ref target changes", async () => {
    const directory = await tempDir();
    const schemaPath = path.join(directory, "pet.yaml");
    const specPath = path.join(directory, "api.yaml");
    await writeFile(
      schemaPath,
      "type: object\nrequired: [id]\nproperties:\n  id:\n    type: string\n",
      "utf8",
    );
    await writeFile(
      specPath,
      [
        "openapi: 3.0.4",
        "info: { title: Split, version: 1.0.0 }",
        "paths:",
        "  /pets:",
        "    get:",
        "      operationId: listPets",
        "      responses:",
        '        "200":',
        "          description: ok",
        "          content:",
        "            application/json:",
        "              schema:",
        '                $ref: "#/components/schemas/Pet"',
        "components:",
        "  schemas:",
        "    Pet:",
        '      $ref: "./pet.yaml"',
      ].join("\n"),
      "utf8",
    );

    const cacheDir = await tempDir();
    const first = await ensureGenerated(specPath, { cacheDir });
    const firstPet = await readFile(
      path.join(first, "schemas", "Pet.ts"),
      "utf8",
    );
    expect(firstPet).not.toContain("nickname");

    await writeFile(
      schemaPath,
      "type: object\nrequired: [id, nickname]\nproperties:\n  id:\n    type: string\n  nickname:\n    type: string\n",
      "utf8",
    );

    const second = await ensureGenerated(specPath, { cacheDir });
    expect(second).not.toBe(first);
    const secondPet = await readFile(
      path.join(second, "schemas", "Pet.ts"),
      "utf8",
    );
    expect(secondPet).toContain("nickname");
  });

  it("publishes the client through the real apical-ts pipeline", async () => {
    const directory = await tempDir();

    const outDir = await ensureGenerated(FIXTURE, { cacheDir: directory });

    expect(craftVersion()).not.toBe("unknown");
    expect(
      await readFile(path.join(outDir, "client", "index.ts"), "utf8"),
    ).toContain("getThing");
    expect(
      await readFile(path.join(outDir, "schemas", "index.ts"), "utf8"),
    ).toContain("Thing");
  });

  it("preserves cause when publishing fails due to a held recovery lock", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const outDir = cacheDirFor(directory, spec);
    const lockDir = `${outDir}.recover-lock`;
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "partial.txt"), "broken", "utf8");
    await mkdir(lockDir, { recursive: true });

    let thrown: unknown;
    try {
      await ensureGenerated(spec, {
        cacheDir: directory,
        generate: fakeGenerate(),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain(
      `Failed to publish generated cache at ${outDir}`,
    );
    expect((thrown as Error).cause).toBeTruthy();
  });

  it("prunes previous cache directories for matching spec and options while preserving others", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const specA = path.join(directory, "specA.yaml");
    const specB = path.join(directory, "specB.yaml");
    await writeFile(specA, "openapi: 3.0.4\n# v1\n", "utf8");
    await writeFile(specB, "openapi: 3.0.4\n# other\n", "utf8");

    const firstA = await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
      pruneGraceMs: 0,
    });
    const keptStrictA = await ensureGenerated(specA, {
      cacheDir,
      extraProps: "strict",
      generate: fakeGenerate(),
      pruneGraceMs: 0,
    });
    const keptB = await ensureGenerated(specB, {
      cacheDir,
      generate: fakeGenerate(),
      pruneGraceMs: 0,
    });

    await writeFile(specA, "openapi: 3.0.4\n# v2\n", "utf8");
    const secondA = await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
      pruneGraceMs: 0,
    });

    expect(secondA).not.toBe(firstA);
    // This process may still serve v1, so it stays leased and is not pruned.
    await expect(stat(firstA)).resolves.toBeTruthy();
    await expect(stat(secondA)).resolves.toBeTruthy();
    const leases = await readdir(path.join(cacheDir, ".readers"));
    expect(
      leases.some((entry) => entry.endsWith(`.${path.basename(firstA)}`)),
    ).toBe(true);
    expect(
      leases.some((entry) => entry.endsWith(`.${path.basename(secondA)}`)),
    ).toBe(true);

    // Once this process looks gone, the superseded revisions are collected.
    await writeFile(specA, "openapi: 3.0.4\n# v3\n", "utf8");
    const thirdA = await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
      isProcessAlive: () => false,
      pruneGraceMs: 0,
    });

    expect(thirdA).not.toBe(secondA);
    await expect(stat(firstA)).rejects.toThrow();
    await expect(stat(secondA)).rejects.toThrow();
    await expect(stat(keptStrictA)).resolves.toBeTruthy();
    await expect(stat(keptB)).resolves.toBeTruthy();
  });

  it("keeps identical spec contents in separate cache directories", async () => {
    const cacheDir = await tempDir();
    const first = await tempDir();
    const second = await tempDir();
    const content = "openapi: 3.0.4\n";
    const specA = await specFile(first, content);
    const specB = await specFile(second, content);

    const outA = await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
    });
    const outB = await ensureGenerated(specB, {
      cacheDir,
      generate: fakeGenerate(),
    });

    expect(outA).not.toBe(outB);
    expect(outA).toBe(cacheDirFor(cacheDir, specA, content));
    expect(outB).toBe(cacheDirFor(cacheDir, specB, content));

    // Editing one spec must not invalidate the other spec's cache.
    await writeFile(specA, "openapi: 3.0.4\n# changed\n", "utf8");
    const changedA = await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
      pruneGraceMs: 0,
    });

    expect(changedA).not.toBe(outA);
    // `outA` stays leased by this live process, so it survives pruning.
    await expect(stat(outA)).resolves.toBeTruthy();
    await expect(stat(outB)).resolves.toBeTruthy();

    await writeFile(specA, "openapi: 3.0.4\n# changed again\n", "utf8");
    await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
      isProcessAlive: () => false,
      pruneGraceMs: 0,
    });

    await expect(stat(outA)).rejects.toThrow();
    await expect(stat(changedA)).rejects.toThrow();
    await expect(stat(outB)).resolves.toBeTruthy();
  });

  it("regenerates when the inputs change while generation is running", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n# v1\n");
    const stale = cacheDirFor(cacheDir, spec, "openapi: 3.0.4\n# v1\n");
    const fresh = cacheDirFor(cacheDir, spec, "openapi: 3.0.4\n# v2\n");
    const writes: string[] = [];

    const outDir = await ensureGenerated(spec, {
      cacheDir,
      pruneGraceMs: 0,
      generate: async (options: GenerateInput) => {
        // Read the spec the way the real generator does, then let an edit land
        // before this attempt publishes.
        const seen = await readFile(spec, "utf8");
        writes.push(seen);
        await mkdir(options.output, { recursive: true });
        await writeFile(path.join(options.output, "seen.txt"), seen, "utf8");
        if (seen.includes("# v1")) {
          await writeFile(spec, "openapi: 3.0.4\n# v2\n", "utf8");
        }
      },
    });

    expect(writes).toHaveLength(2);
    expect(outDir).toBe(fresh);
    expect(outDir).not.toBe(stale);
    expect(await readFile(path.join(outDir, "seen.txt"), "utf8")).toContain(
      "# v2",
    );
    await expect(stat(stale)).rejects.toThrow();
  });

  it("gives up when the inputs keep changing during generation", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n# 0\n");
    let attempt = 0;

    await expect(
      ensureGenerated(spec, {
        cacheDir,
        generate: async (options: GenerateInput) => {
          attempt += 1;
          await mkdir(options.output, { recursive: true });
          await writeFile(spec, `openapi: 3.0.4\n# ${attempt}\n`, "utf8");
        },
      }),
    ).rejects.toThrow(/kept changing/);

    expect(attempt).toBe(3);
  });

  it("respects pruneGraceMs and never prunes a newer cache when an older run finishes later", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const specA = path.join(directory, "specA.yaml");
    await writeFile(specA, "openapi: 3.0.4\n# v1\n", "utf8");

    const firstA = await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
    });

    await writeFile(specA, "openapi: 3.0.4\n# v2\n", "utf8");
    // Default pruneGraceMs keeps recently created cache entries intact.
    const secondA = await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
    });
    await expect(stat(firstA)).resolves.toBeTruthy();
    await expect(stat(secondA)).resolves.toBeTruthy();

    // Simulate a newer cache entry written with a future timestamp.
    const newerKey = "abcdef0123456789";
    const newerDir = path.join(cacheDir, newerKey);
    const firstMarker = JSON.parse(
      await readFile(path.join(firstA, ".complete"), "utf8"),
    ) as { options: string; spec: string };
    await mkdir(newerDir, { recursive: true });
    await writeFile(
      path.join(newerDir, ".complete"),
      JSON.stringify({
        createdAt: Date.now() + 60_000,
        options: firstMarker.options,
        spec: firstMarker.spec,
      }),
      "utf8",
    );

    // Treat this process's leases as abandoned so superseded revisions become
    // prunable again.
    await writeFile(specA, "openapi: 3.0.4\n# v3\n", "utf8");
    const thirdA = await ensureGenerated(specA, {
      cacheDir,
      generate: fakeGenerate(),
      isProcessAlive: () => false,
      pruneGraceMs: 0,
    });

    expect(thirdA).not.toBe(secondA);
    await expect(stat(secondA)).rejects.toThrow();
    await expect(stat(newerDir)).resolves.toBeTruthy();
  });

  it("never prunes a cache directory a live cross-process reader still holds", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n# v1\n");

    const pinned = await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
    });

    // Pretend another live process is still reading `pinned`.
    const readers = path.join(cacheDir, ".readers");
    const [ownLease] = await readdir(readers);
    const [scope] = ownLease!.split(".");
    const foreignLease = path.join(
      readers,
      `${scope}.98765.${path.basename(pinned)}`,
    );
    await writeFile(foreignLease, "", "utf8");

    await writeFile(spec, "openapi: 3.0.4\n# v2\n", "utf8");
    const newer = await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
      pruneGraceMs: 0,
      isProcessAlive: (pid) => pid === 98765,
    });

    expect(newer).not.toBe(pinned);
    await expect(stat(pinned)).resolves.toBeTruthy();

    // Once that reader is gone the superseded cache entry is collected.
    await rm(foreignLease, { force: true });
    await writeFile(spec, "openapi: 3.0.4\n# v3\n", "utf8");
    await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
      pruneGraceMs: 0,
      isProcessAlive: (pid) => pid === 98765,
    });

    await expect(stat(pinned)).rejects.toThrow();
  });

  it("keeps a live process's lease regardless of its age", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n# v1\n");

    const pinned = await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
    });
    const readers = path.join(cacheDir, ".readers");
    const leased = async (): Promise<boolean> =>
      (await readdir(readers)).some((entry) =>
        entry.endsWith(`.${path.basename(pinned)}`),
      );
    expect(await leased()).toBe(true);

    // A long-lived reader keeps its revision however old the lease file is.
    await expireLeases(cacheDir);

    await writeFile(spec, "openapi: 3.0.4\n# v2\n", "utf8");
    const newer = await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
      pruneGraceMs: 0,
    });

    expect(newer).not.toBe(pinned);
    await expect(stat(pinned)).resolves.toBeTruthy();
    expect(await leased()).toBe(true);
  });

  it("removes the lease of a process that no longer exists", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n# v1\n");

    const pinned = await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
    });
    const readers = path.join(cacheDir, ".readers");
    expect(
      (await readdir(readers)).some((entry) =>
        entry.endsWith(`.${path.basename(pinned)}`),
      ),
    ).toBe(true);

    await writeFile(spec, "openapi: 3.0.4\n# v2\n", "utf8");
    await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
      pruneGraceMs: 0,
      // Every pid looks gone, so the scan collects the abandoned lease.
      isProcessAlive: (pid) => pid !== process.pid,
    });

    await expect(stat(pinned)).rejects.toThrow();
    expect(
      (await readdir(readers)).some((entry) =>
        entry.endsWith(`.${path.basename(pinned)}`),
      ),
    ).toBe(false);
  });

  it("fails generation when the reader lease cannot be created", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    await writeFile(path.join(cacheDir, ".readers"), "not a directory", "utf8");

    await expect(
      ensureGenerated(spec, { cacheDir, generate: fakeGenerate() }),
    ).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("regenerates when the revision is pruned while the caller waits for the cache lock", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const content = "openapi: 3.0.4\n";
    const spec = await specFile(directory, content);
    const outDir = cacheDirFor(cacheDir, spec, content);

    await ensureGenerated(spec, { cacheDir, generate: fakeGenerate() });
    await expect(stat(outDir)).resolves.toBeTruthy();

    // Hold the cache-root lock so the cache hit cannot finish its pin...
    const lockDir = path.join(cacheDir, ".prune-lock");
    await mkdir(lockDir, { recursive: true });

    const generate = fakeGenerate();
    const pending = ensureGenerated(spec, {
      cacheDir,
      generate,
      pruneGraceMs: 0,
    });
    await delay(80);
    // ...then delete the revision, the way a concurrent pruner would.
    await rm(outDir, { recursive: true, force: true });
    await rm(lockDir, { recursive: true, force: true });

    const result = await pending;

    expect(result).toBe(outDir);
    expect(generate.calls).toHaveLength(1);
    await expect(stat(path.join(outDir, ".complete"))).resolves.toBeTruthy();
  });

  it("recovers a prune lock whose recorded owner is gone instead of waiting out the age limit", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const lockDir = path.join(cacheDir, ".prune-lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      path.join(lockDir, "owner"),
      JSON.stringify({ pid: 98765 }),
      "utf8",
    );

    const started = Date.now();
    await ensureGenerated(spec, {
      cacheDir,
      generate: fakeGenerate(),
      isProcessAlive: () => false,
      pruneGraceMs: 0,
    });

    expect(Date.now() - started).toBeLessThan(900);
    await expect(stat(lockDir)).rejects.toThrow();
  });

  it("keeps an aged prune lock while its recorded owner is alive", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const lockDir = path.join(cacheDir, ".prune-lock");
    await mkdir(lockDir);
    await writeFile(
      path.join(lockDir, "owner"),
      JSON.stringify({ pid: process.pid }),
      "utf8",
    );
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(lockDir, old, old);

    await expect(
      ensureGenerated(spec, { cacheDir, generate: fakeGenerate() }),
    ).rejects.toThrow(/\.prune-lock[\s\S]*retry/);
    await expect(stat(lockDir)).resolves.toBeTruthy();
  }, 20_000);

  it("fails with a prune-lock error instead of returning an unpinned directory", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const lockDir = path.join(cacheDir, ".prune-lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      path.join(lockDir, "owner"),
      JSON.stringify({ pid: process.pid }),
      "utf8",
    );

    await expect(
      ensureGenerated(spec, { cacheDir, generate: fakeGenerate() }),
    ).rejects.toThrow(/\.prune-lock[\s\S]*retry/);
  }, 20_000);

  it("regenerates a publication whose entry is pruned before the pin", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const content = "openapi: 3.0.4\n";
    const spec = await specFile(directory, content);
    const outDir = cacheDirFor(cacheDir, spec, content);
    const lockDir = path.join(cacheDir, ".prune-lock");
    await mkdir(lockDir, { recursive: true });

    const generate = fakeGenerate();
    const pending = ensureGenerated(spec, {
      cacheDir,
      generate,
      pruneGraceMs: 0,
    });

    // Let the publication land, then delete it the way a concurrent pruner
    // would while the pin waits for the lock.
    for (let poll = 0; poll < 200; poll += 1) {
      if (await exists(path.join(outDir, ".complete"))) {
        break;
      }
      await delay(5);
    }
    await rm(outDir, { recursive: true, force: true });
    await rm(lockDir, { recursive: true, force: true });

    await expect(pending).resolves.toBe(outDir);
    expect(generate.calls).toHaveLength(2);
    await expect(stat(path.join(outDir, ".complete"))).resolves.toBeTruthy();
  });

  it("forwards extraProps and formatOverrides to the apical-ts pipeline", async () => {
    const directory = await tempDir();
    const taxCodePath = path.join(directory, "TaxCode.ts");
    const specPath = path.join(directory, "api.yaml");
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

    const outDir = await ensureGenerated(specPath, {
      cacheDir: directory,
      extraProps: "strict",
      formatOverrides: { "tax-code": "./TaxCode.ts#TaxCode" },
      baseDir: directory,
    });

    const personSchema = await readFile(
      path.join(outDir, "schemas", "Person.ts"),
      "utf8",
    );
    expect(personSchema).toContain(".strict()");
    expect(personSchema).toContain("TaxCode");
  });

  it("resolves package-private format overrides from the consumer project", async () => {
    const project = await tempDir();
    const cacheDir = await tempDir();
    const specPath = await specFile(project, "openapi: 3.0.4\npaths: {}\n");
    const targetPath = path.join(project, "TaxCode.ts");
    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify({ imports: { "#tax/code": "./TaxCode.ts" } }),
      "utf8",
    );
    await writeFile(targetPath, "export const TaxCode = {};\n", "utf8");

    let generatedOptions: GenerateInput | undefined;
    await ensureGenerated(specPath, {
      baseDir: project,
      cacheDir,
      formatOverrides: [
        {
          format: "tax-code",
          import: { kind: "module", specifier: "#tax/code" },
          importName: "TaxCode",
        },
      ],
      generate: async (options) => {
        generatedOptions = options;
        await fakeGenerate()(options);
      },
    });

    expect(generatedOptions?.formatOverrides).toEqual([
      {
        format: "tax-code",
        import: { kind: "path", path: await realpath(targetPath) },
        importName: "TaxCode",
      },
    ]);
  });

  it("links project dependencies into an external generated cache", async () => {
    const project = await tempDir();
    const cacheDir = await tempDir();
    const specPath = await specFile(project, "openapi: 3.0.4\n");
    const projectModules = path.join(project, "node_modules");
    const zodPackage = path.join(projectModules, "zod");
    await mkdir(zodPackage, { recursive: true });
    await writeFile(
      path.join(zodPackage, "package.json"),
      JSON.stringify({ main: "index.js" }),
      "utf8",
    );
    await writeFile(
      path.join(zodPackage, "index.js"),
      "module.exports = {};\n",
    );

    const outDir = await ensureGenerated(specPath, {
      baseDir: project,
      cacheDir,
      generate: fakeGenerate(),
    });

    expect(createRequire(path.join(outDir, "client.ts")).resolve("zod")).toBe(
      await realpath(path.join(zodPackage, "index.js")),
    );
  });

  it("skips linking node_modules when the cache sits inside the project root", async () => {
    const project = await tempDir();
    const specPath = await specFile(project, "openapi: 3.0.4\n");
    const zodPackage = path.join(project, "node_modules", "zod");
    await mkdir(zodPackage, { recursive: true });
    await writeFile(
      path.join(zodPackage, "package.json"),
      JSON.stringify({ main: "index.js" }),
      "utf8",
    );
    await writeFile(
      path.join(zodPackage, "index.js"),
      "module.exports = {};\n",
      "utf8",
    );

    const outDir = await ensureGenerated(specPath, {
      baseDir: project,
      generate: fakeGenerate(),
    });

    await expect(exists(path.join(outDir, "node_modules"))).resolves.toBe(
      false,
    );
  });

  it("prefers an ancestor node_modules holding zod in a monorepo for external caches", async () => {
    const monorepo = await tempDir();
    const cacheDir = await tempDir();
    const appDir = path.join(monorepo, "packages", "app");
    await mkdir(path.join(appDir, "node_modules"), { recursive: true });
    const rootZod = path.join(monorepo, "node_modules", "zod");
    await mkdir(rootZod, { recursive: true });
    await writeFile(
      path.join(rootZod, "package.json"),
      JSON.stringify({ main: "index.js" }),
      "utf8",
    );
    await writeFile(
      path.join(rootZod, "index.js"),
      "module.exports = {};\n",
      "utf8",
    );
    const specPath = await specFile(appDir, "openapi: 3.0.4\n");

    const outDir = await ensureGenerated(specPath, {
      baseDir: appDir,
      cacheDir,
      generate: fakeGenerate(),
    });

    expect(createRequire(path.join(outDir, "client.ts")).resolve("zod")).toBe(
      await realpath(path.join(rootZod, "index.js")),
    );
  });

  it("reuses the cache for specs containing non-UTF-8 bytes in comments", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const specPath = path.join(directory, "non-utf8.yaml");
    await writeFile(
      specPath,
      Buffer.concat([
        Buffer.from("openapi: 3.0.4\n# "),
        Buffer.from([0xff]),
        Buffer.from("\n"),
      ]),
    );
    const baseGenerate = fakeClientGenerate();
    const generate = vi.fn(baseGenerate);

    await buildVirtualModuleWithDeps(specPath, { cacheDir, generate });
    await buildVirtualModuleWithDeps(specPath, { cacheDir, generate });

    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("reclaims a stale .prune-lock-reclaim directory left by a dead process", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const specPath = await specFile(directory, "openapi: 3.0.4\n");
    const reclaimDir = path.join(cacheDir, ".prune-lock-reclaim");
    await mkdir(reclaimDir, { recursive: true });
    await writeFile(
      path.join(reclaimDir, "owner"),
      JSON.stringify({ at: Date.now(), pid: 999_999, token: "dead" }),
      "utf8",
    );

    await ensureGenerated(specPath, {
      cacheDir,
      generate: fakeGenerate(),
      isProcessAlive: (pid) => pid !== 999_999,
    });

    await expect(exists(reclaimDir)).resolves.toBe(false);
  });

  it("releases .prune-lock without blocking on a held .prune-lock-reclaim", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const specPath = await specFile(directory, "openapi: 3.0.4\n");
    const reclaimDir = path.join(cacheDir, ".prune-lock-reclaim");
    await mkdir(reclaimDir, { recursive: true });
    await writeFile(
      path.join(reclaimDir, "owner"),
      JSON.stringify({ at: Date.now(), pid: process.pid, token: "other" }),
      "utf8",
    );
    const staleReleasing = path.join(
      cacheDir,
      ".prune-lock.releasing-999999-1-deadbeef",
    );
    await mkdir(staleReleasing, { recursive: true });

    const started = Date.now();
    const outDir = await ensureGenerated(specPath, {
      cacheDir,
      generate: fakeGenerate(),
      isProcessAlive: (pid) => pid === process.pid,
    });

    expect(Date.now() - started).toBeLessThan(900);
    await expect(stat(outDir)).resolves.toBeTruthy();
    await expect(exists(path.join(cacheDir, ".prune-lock"))).resolves.toBe(
      false,
    );
    await expect(exists(staleReleasing)).resolves.toBe(false);
    await expect(exists(reclaimDir)).resolves.toBe(true);
  });

  it("isolates external caches per consumer node_modules to avoid symlink races", async () => {
    const root = await tempDir();
    const cacheDir = await tempDir();
    const projectA = path.join(root, "app-a");
    const projectB = path.join(root, "app-b");
    for (const [project, tag] of [
      [projectA, "zod-a"],
      [projectB, "zod-b"],
    ] as const) {
      const zodDir = path.join(project, "node_modules", "zod");
      await mkdir(zodDir, { recursive: true });
      await writeFile(
        path.join(zodDir, "package.json"),
        JSON.stringify({ main: "index.js" }),
        "utf8",
      );
      await writeFile(
        path.join(zodDir, "index.js"),
        `module.exports = ${JSON.stringify(tag)};\n`,
        "utf8",
      );
    }

    const specDir = path.join(root, "specs");
    await mkdir(specDir, { recursive: true });
    const specPath = await specFile(specDir, "openapi: 3.0.4\n");

    const [outA, outB] = await Promise.all([
      ensureGenerated(specPath, {
        baseDir: projectA,
        cacheDir,
        generate: fakeGenerate(),
        pruneGraceMs: 0,
      }),
      ensureGenerated(specPath, {
        baseDir: projectB,
        cacheDir,
        generate: fakeGenerate(),
        pruneGraceMs: 0,
      }),
    ]);

    expect(outA).not.toBe(outB);
    expect(createRequire(path.join(outA, "client.ts")).resolve("zod")).toBe(
      await realpath(path.join(projectA, "node_modules", "zod", "index.js")),
    );
    expect(createRequire(path.join(outB, "client.ts")).resolve("zod")).toBe(
      await realpath(path.join(projectB, "node_modules", "zod", "index.js")),
    );

    // Pruning revisions for projectB must not delete projectA's revision.
    await writeFile(specPath, "openapi: 3.0.4\n# v2\n", "utf8");
    const outB2 = await ensureGenerated(specPath, {
      baseDir: projectB,
      cacheDir,
      generate: fakeGenerate(),
      isProcessAlive: () => false,
      pruneGraceMs: 0,
    });
    expect(outB2).not.toBe(outB);
    await expect(stat(outB)).rejects.toThrow();
    await expect(stat(outA)).resolves.toBeTruthy();
  });

  it("does not recreate an incomplete directory if a warm entry is pruned before pinning", async () => {
    const project = await tempDir();
    const cacheDir = await tempDir();
    const specPath = await specFile(project, "openapi: 3.0.4\n");
    const zodPackage = path.join(project, "node_modules", "zod");
    await mkdir(zodPackage, { recursive: true });
    await writeFile(
      path.join(zodPackage, "package.json"),
      JSON.stringify({ main: "index.js" }),
      "utf8",
    );
    await writeFile(
      path.join(zodPackage, "index.js"),
      "module.exports = {};\n",
      "utf8",
    );

    const firstOutDir = await ensureGenerated(specPath, {
      baseDir: project,
      cacheDir,
      generate: fakeGenerate(),
    });
    // Simulate a concurrent pruner holding the prune lock and deleting the entry
    // while our warm-cache lookup is waiting to pin it.
    const pruneLock = path.join(cacheDir, ".prune-lock");
    await mkdir(pruneLock, { recursive: true });
    await writeFile(
      path.join(pruneLock, "owner"),
      JSON.stringify({ at: Date.now(), pid: 999_999, token: "pruner" }),
      "utf8",
    );

    let pruned = false;
    const generate = vi.fn(fakeGenerate());
    const outDir = await ensureGenerated(specPath, {
      baseDir: project,
      cacheDir,
      generate,
      isProcessAlive: (pid) => {
        if (pid === 999_999 && !pruned) {
          pruned = true;
          rmSync(firstOutDir, { recursive: true, force: true });
        }
        return pid !== 999_999;
      },
    });

    expect(outDir).toBe(firstOutDir);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(createRequire(path.join(outDir, "client.ts")).resolve("zod")).toBe(
      await realpath(path.join(zodPackage, "index.js")),
    );
  });

  it("validates override paths relative to the selected generated cache", async () => {
    const directory = await tempDir();
    const project = path.join(directory, "project#1");
    const cacheDir = path.join(directory, "cache");
    await mkdir(project, { recursive: true });
    const specPath = await specFile(project, "openapi: 3.0.4\n");

    await expect(
      ensureGenerated(specPath, {
        baseDir: project,
        cacheDir,
        formatOverrides: { tax: "./TaxCode.ts" },
        generate: fakeGenerate(),
      }),
    ).rejects.toBeInstanceOf(OptionValidationError);
  });

  it("rejects percent escapes in the emitted override path", async () => {
    const directory = await tempDir();
    const project = path.join(directory, "project");
    const cacheDir = path.join(directory, "cache");
    await mkdir(project, { recursive: true });
    const specPath = await specFile(project, "openapi: 3.0.4\n");

    await expect(
      ensureGenerated(specPath, {
        baseDir: project,
        cacheDir,
        formatOverrides: { tax: "./Tax%20Code.ts" },
        generate: fakeGenerate(),
      }),
    ).rejects.toThrow(/percent escape|%/);
  });

  it("reports YAML syntax errors instead of serving identifiable specs as text", async () => {
    const directory = await tempDir();
    const specPath = await specFile(directory, "openapi: 3.0.4\npaths: [\n");
    const generate = vi.fn(fakeGenerate());

    await expect(
      buildVirtualModuleWithDeps(specPath, { generate }),
    ).rejects.toThrow(/unexpected end|flow/i);
    expect(generate).not.toHaveBeenCalled();
  });
});

/** Write `files` (relative path => text) into `directory`. */
async function writeTree(
  directory: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(directory, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }
}

/** Extracted module specifiers from a generated facade. */
function facadeSpecifiers(facade: string): string[] {
  return [...facade.matchAll(/from (\S+);$/gm)].map(
    (match) => JSON.parse(match[1]!) as string,
  );
}

describe("buildFacade", () => {
  it("re-exports the client, the schemas and the runtime config", async () => {
    const facade = await buildFacade(
      "/app/specs/petstore.yaml",
      "/app/specs/.apical/abc123",
    );

    expect(facade).toBe(
      [
        "// Generated by @apical-ts/content-mapper. Do not edit.",
        'export * from "./.apical/abc123/client/index.ts";',
        'export * from "./.apical/abc123/schemas/index.ts";',
        'export * from "./.apical/abc123/client/runtime.ts";',
        "",
      ].join("\n"),
    );
  });

  it("re-exports a colliding module as a namespace so no name is exported twice", async () => {
    const outDir = await tempDir();
    const specPath = "/app/specs/petstore.yaml";
    await writeTree(outDir, {
      "client/index.ts": "export interface GlobalConfig {}\n",
      "schemas/index.ts": "export const Thing = 1;\n",
      "client/runtime.ts":
        "export interface GlobalConfig {}\nexport const globalConfig = {};\n",
    });

    const facade = await buildFacade(specPath, outDir);
    const specifier = (target: string): string =>
      JSON.stringify(moduleSpecifier(specPath, path.join(outDir, target)));

    expect(facade).toBe(
      [
        "// Generated by @apical-ts/content-mapper. Do not edit.",
        `export * from ${specifier("client/index.ts")};`,
        `export * from ${specifier("schemas/index.ts")};`,
        `export * as runtime from ${specifier("client/runtime.ts")};`,
        "",
      ].join("\n"),
    );
  });

  it("disambiguates a namespace that would shadow a plain export", async () => {
    const outDir = await tempDir();
    const specPath = "/app/specs/petstore.yaml";
    await writeTree(outDir, {
      "client/index.ts":
        "export const runtime = 1;\nexport interface GlobalConfig {}\n",
      "schemas/index.ts": "export const Thing = 1;\n",
      "client/runtime.ts": "export interface GlobalConfig {}\n",
    });

    const facade = await buildFacade(specPath, outDir);

    expect(facade).toContain("export * as runtimeModule from ");
    expect(facade).not.toContain("export * as runtime from ");
  });

  it("namespaces the route and server indexes when they are requested", async () => {
    const outDir = await tempDir();
    const specPath = "/app/specs/petstore.yaml";
    await writeTree(outDir, {
      "client/index.ts": "export const getPets = true;\n",
      "schemas/index.ts": "export const Thing = 1;\n",
      "client/runtime.ts": "export interface GlobalConfig {}\n",
      "routes/index.ts": "export const getPetsClientRoute = {};\n",
      "server/index.ts": "export const getPets = true;\n",
    });

    const facade = await buildFacade(specPath, outDir, {
      includeRoutes: true,
      includeServer: true,
    });

    expect(facade).toContain("export * as routes from ");
    expect(facade).toContain("export * as server from ");
  });

  it("skips a missing server index even when one was requested", async () => {
    const outDir = await tempDir();
    const specPath = "/app/specs/petstore.yaml";
    await writeTree(outDir, {
      "client/index.ts": "export const getPets = true;\n",
      "schemas/index.ts": "export const Thing = 1;\n",
      "client/runtime.ts": "export interface GlobalConfig {}\n",
      "routes/index.ts": "export const getPetsClientRoute = {};\n",
    });

    const facade = await buildFacade(specPath, outDir, {
      includeRoutes: true,
      includeServer: true,
    });

    expect(facade).toContain("export * as routes from ");
    expect(facade).not.toContain("export * as server from ");
  });

  it("keeps a namespace name that matches a member of its own module", async () => {
    const outDir = await tempDir();
    const specPath = "/app/specs/petstore.yaml";
    await writeTree(outDir, {
      "client/index.ts": "export const getPets = true;\n",
      "schemas/index.ts": "export const Thing = 1;\n",
      "client/runtime.ts": "export interface GlobalConfig {}\n",
      "routes/index.ts": [
        "export const getPetsClientRoute = {};",
        "export const routes = { getPets: getPetsClientRoute };",
      ].join("\n"),
    });

    const facade = await buildFacade(specPath, outDir, {
      includeRoutes: true,
    });

    expect(facade).toContain("export * as routes from ");
    expect(facade).not.toContain("export * as routesModule from ");
  });

  it("renames a namespace that would shadow a flat export, even when its own module exports the same name", async () => {
    const outDir = await tempDir();
    const specPath = "/app/specs/petstore.yaml";
    await writeTree(outDir, {
      "client/index.ts": "export const routes = true;\n",
      "schemas/index.ts": "export const Thing = 1;\n",
      "client/runtime.ts": "export interface GlobalConfig {}\n",
      "routes/index.ts": [
        "export const getPetsClientRoute = {};",
        "export const routes = { getPets: getPetsClientRoute };",
      ].join("\n"),
    });

    const facade = await buildFacade(specPath, outDir, {
      includeRoutes: true,
    });

    expect(facade).toContain("export * as routesModule from ");
    expect(facade).not.toContain("export * as routes from ");
  });

  it("preserves string and template literals with comment markers when detecting export collisions", async () => {
    const outDir = await tempDir();
    const specPath = "/app/specs/petstore.yaml";
    await writeTree(outDir, {
      "client/index.ts":
        "export interface GlobalConfig {}\nexport interface FakeExport {}\n",
      "schemas/index.ts": "export const Thing = 1;\n",
      "client/runtime.ts": [
        "// leading comment",
        "/* block comment: export interface OnlyInComment {} */",
        'const accept = "*/*";',
        'const escaped = "escaped \\" /* still string */ \\\\";',
        "const templ = `template /* literal */`;",
        "export/*inline*/interface GlobalConfig {}",
        'const closing = "*/";',
        "export const globalConfig = {};",
        "// trailing comment without newline",
      ].join("\n"),
    });

    const facade = await buildFacade(specPath, outDir);

    expect(facade).toContain("export * as runtime from ");
  });

  it("escapes an output directory containing quotes into a valid string literal", async () => {
    const outDir = await tempDir();
    const quoted = path.join(outDir, 'we"ird');

    const facade = await buildFacade("/app/specs/petstore.yaml", quoted);
    const specifiers = facadeSpecifiers(facade);

    expect(specifiers).toHaveLength(3);
    expect(specifiers[0]!.endsWith('/we"ird/client/index.ts')).toBe(true);
  });

  it("rejects a URL-special output directory when specifiers are literal paths", async () => {
    const outDir = await tempDir();

    for (const character of ["#", "?"]) {
      const target = path.join(outDir, `hash${character}dir`);
      await expect(
        buildFacade("/app/specs/petstore.yaml", target),
      ).rejects.toThrow(/cacheDir/);
    }
  });

  it("percent-encodes URL-special output directories for URL resolvers", async () => {
    const outDir = await tempDir();
    const target = path.join(outDir, "hash#dir");

    const facade = await buildFacade("/app/specs/petstore.yaml", target, {
      urlSpecifiers: true,
    });
    const specifier = facadeSpecifiers(facade)[0]!;

    expect(specifier).toContain("hash%23dir");
    expect(specifier).not.toContain("hash#dir");
  });

  it("points at files the generator actually writes", async () => {
    const directory = await tempDir();
    const facade = await buildVirtualModule(FIXTURE, { cacheDir: directory });

    const imported = [...facade.matchAll(/from "([^"]+)"/g)].map(
      (match) => match[1]!,
    );

    expect(imported).toHaveLength(3);
    for (const specifier of imported) {
      const target = path.resolve(path.dirname(FIXTURE), specifier);
      await expect(stat(target)).resolves.toBeTruthy();
    }
  });

  it("exposes the real route and server modules under namespaces when the flags request them", async () => {
    const directory = await tempDir();
    const facade = await buildVirtualModule(FIXTURE, {
      cacheDir: directory,
      includeRoutes: true,
      includeServer: true,
    });

    expect(facade).toContain("export * as routes from ");
    expect(facade).toContain("export * as server from ");

    const imported = [...facade.matchAll(/from "([^"]+)"/g)].map(
      (match) => match[1]!,
    );
    expect(imported).toHaveLength(5);
    for (const specifier of imported) {
      const target = path.resolve(path.dirname(FIXTURE), specifier);
      await expect(stat(target)).resolves.toBeTruthy();
    }

    const routeSpecifier = imported.find((specifier) =>
      specifier.endsWith("routes/index.ts"),
    );
    const serverSpecifier = imported.find((specifier) =>
      specifier.endsWith("server/index.ts"),
    );
    expect(routeSpecifier).toBeTruthy();
    expect(serverSpecifier).toBeTruthy();

    const routesIndex = await readFile(
      path.resolve(path.dirname(FIXTURE), routeSpecifier!),
      "utf8",
    );
    expect(routesIndex).toContain("getThingClientRoute");
    expect(routesIndex).toContain("getThingServerRoute");
    expect(routesIndex).toContain("export const routes");

    const serverIndex = await readFile(
      path.resolve(path.dirname(FIXTURE), serverSpecifier!),
      "utf8",
    );
    expect(serverIndex).toContain("getThingWrapper");
    expect(serverIndex).toContain("getThingHandler");
    expect(serverIndex).toContain("export const routes");
  });

  it("re-exports generated server and route modules through namespaces when the flags request them", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\npaths: {}\n");
    const base = fakeClientGenerate();
    // Mirrors the real craft output: both indexes carry a `routes` object,
    // and each is written only when the corresponding flag reaches the
    // generator.
    const generate = vi.fn<GenerateFn>(async (options: GenerateInput) => {
      await base(options);
      if (options.generateRoutes) {
        await writeTree(options.output, {
          "routes/index.ts": [
            "export const getPetsClientRoute = {};",
            "export const routes = { getPets: getPetsClientRoute };",
          ].join("\n"),
        });
      }
      if (options.generateServer) {
        await writeTree(options.output, {
          "server/index.ts": [
            "export const getPetsWrapper = true;",
            "export const routes = { getPets: getPetsWrapper };",
          ].join("\n"),
        });
      }
    });
    const options = {
      cacheDir: directory,
      generate,
      includeRoutes: true,
      includeServer: true,
    } as const;

    const module = await buildVirtualModule(spec, options);
    expect(module).toContain("export * as routes from ");
    expect(module).toContain("export * as server from ");

    // The same request is served from the cache without generating again.
    await buildVirtualModule(spec, options);
    expect(generate).toHaveBeenCalledTimes(1);

    // A different flag combination is a different cache entry.
    const plain = await buildVirtualModule(spec, {
      cacheDir: directory,
      generate,
    });
    expect(plain).not.toContain("export * as routes from ");
    expect(plain).not.toContain("export * as server from ");
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("serves a non-OpenAPI fragment as its own text without invoking the generator", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const content = "Pet:\n  type: object\n";
    const spec = await specFile(directory, content);
    const generate = vi.fn<GenerateFn>();

    const module = await buildVirtualModule(spec, {
      cacheDir,
      generate,
    });

    expect(module).toBe(`export default ${JSON.stringify(content)};\n`);
    expect(generate).not.toHaveBeenCalled();
    expect(await readdir(cacheDir)).toEqual([]);
  });

  it("serves an empty OpenAPI skeleton as text when no modules are produced", async () => {
    const directory = await tempDir();
    const content = "openapi: 3.0.4\ninfo:\n  title: Empty\n";
    const spec = await specFile(directory, content);

    const module = await buildVirtualModule(spec, {
      cacheDir: directory,
      generate: async (options: GenerateInput) => {
        const files = [
          ["client/index.ts", "// No valid operations found to export\n"],
          ["client/runtime.ts", "export type Config = {};\n"],
          ["schemas/index.ts", "export {\n};\n"],
          ["schemas/runtime.ts", "export type Config = {};\n"],
        ] as const;
        for (const [name, text] of files) {
          const target = path.join(options.output, name);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, text, "utf8");
        }
      },
    });

    expect(module).toBe(`export default ${JSON.stringify(content)};\n`);
  });

  it("keeps the facade when only schemas were generated", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\ncomponents: {}\n");

    const module = await buildVirtualModule(spec, {
      cacheDir: directory,
      generate: async (options: GenerateInput) => {
        const files = [
          ["client/index.ts", "// No valid operations found to export\n"],
          ["schemas/index.ts", 'export * from "./Pet.ts";\n'],
          ["schemas/Pet.ts", "export const Pet = {};\n"],
        ] as const;
        for (const [name, text] of files) {
          const target = path.join(options.output, name);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, text, "utf8");
        }
      },
    });

    expect(module).toContain('export * from "./');
    expect(module).toContain("schemas/index.ts");
    expect(module).not.toContain("client/index.ts");
    expect(module).not.toContain("client/runtime.ts");
    expect(module).not.toContain("export default");
  });

  it("generates when only an ancestor of the spec holds URL-special characters", async () => {
    const root = await tempDir();
    const specDir = path.join(root, "specs #1");
    await mkdir(specDir, { recursive: true });
    const content = "openapi: 3.0.4\npaths: {}\n";
    const spec = path.join(specDir, "spec.yaml");
    await writeFile(spec, content, "utf8");

    const module = await buildVirtualModuleWithDeps(spec, {
      baseDir: root,
      generate: fakeClientGenerate(),
    });

    const hash = cacheKey(content, craftVersion(), [], undefined, spec);
    expect(facadeSpecifiers(module.code)).toEqual([
      `./.apical/${hash}/client/index.ts`,
      `./.apical/${hash}/client/runtime.ts`,
    ]);
    expect(module.code).not.toContain("%23");
    expect(module.watchFiles).toEqual([spec]);
    expect(module.watchDirs).toEqual([]);
  });

  it("forwards the directory of a missing $ref as a watch directory", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(
      directory,
      [
        "openapi: 3.0.4",
        "paths: {}",
        "components:",
        "  schemas:",
        "    Missing:",
        "      $ref: ./missing.yaml",
      ].join("\n"),
    );

    const module = await buildVirtualModuleWithDeps(spec, {
      cacheDir,
      generate: fakeClientGenerate(),
    });

    expect(module.watchFiles).toEqual([spec]);
    expect(module.watchDirs).toEqual([directory]);
  });

  it("reports watch files from the final snapshot after a mid-generation retry", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\npaths: {}\n");
    const extra = path.join(directory, "extra.yaml");
    let attempts = 0;

    const module = await buildVirtualModuleWithDeps(spec, {
      cacheDir,
      generate: async (options: GenerateInput) => {
        attempts += 1;
        await fakeClientGenerate()(options);
        if (attempts === 1) {
          // A $ref target appears mid-generation, so the first attempt is
          // published under the wrong key and has to be redone.
          await writeFile(extra, "type: object\n", "utf8");
          await writeFile(
            spec,
            [
              "openapi: 3.0.4",
              "paths: {}",
              "components:",
              "  schemas:",
              "    Extra:",
              "      $ref: ./extra.yaml",
            ].join("\n"),
            "utf8",
          );
        }
      },
    });

    expect(attempts).toBe(2);
    expect(module.watchFiles).toContain(spec);
    expect(module.watchFiles).toContain(extra);
    expect(module.watchDirs).toEqual([]);
  });

  it("omits the empty client index for a schemas-only spec through the real pipeline", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(
      directory,
      [
        "openapi: 3.0.4",
        "info: { title: ModelsOnly, version: 1.0.0 }",
        "paths: {}",
        "components:",
        "  schemas:",
        "    Pet:",
        "      type: object",
        "      required: [id]",
        "      properties:",
        "        id: { type: string }",
      ].join("\n"),
    );

    const module = await buildVirtualModule(spec, { cacheDir });

    expect(module).toContain("schemas/index.ts");
    expect(module).not.toContain("client/index.ts");
    expect(module).not.toContain("client/runtime.ts");
  });

  it("keeps a spec whose only schema is named runtime through the real pipeline", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const content = [
      "openapi: 3.0.4",
      "info: { title: RuntimeOnly, version: 1.0.0 }",
      "paths: {}",
      "components:",
      "  schemas:",
      "    runtime:",
      "      type: string",
      "",
    ].join("\n");
    const spec = await specFile(directory, content);

    const module = await buildVirtualModuleWithDeps(spec, { cacheDir });

    expect(module.code).not.toContain("export default");
    expect(module.code).toContain("schemas/index.ts");

    const outDir = cacheDirFor(cacheDir, spec, content);
    const index = await readFile(
      path.join(outDir, "schemas", "index.ts"),
      "utf8",
    );
    expect(index).toMatch(/\bruntime\b/);
    await expect(
      stat(path.join(outDir, "schemas", "runtime.ts")),
    ).resolves.toBeTruthy();
  });
});

describe("withStdoutSuppressed", () => {
  it("sends stdout writes to stderr and restores the original stream", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const original = process.stdout.write;

    await withStdoutSuppressed(async () => {
      process.stdout.write("generating...\n");
    });

    expect(stderr).toHaveBeenCalledWith("generating...\n");
    expect(stdout).not.toHaveBeenCalled();
    expect(process.stdout.write).toBe(original);
  });

  it("restores the stream only after the outermost call", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const original = process.stdout.write;
    let restoredInsideOuter = true;

    await withStdoutSuppressed(async () => {
      await withStdoutSuppressed(async () => {
        process.stdout.write("inner\n");
      });
      restoredInsideOuter = process.stdout.write === original;
    });

    expect(restoredInsideOuter).toBe(false);
    expect(process.stdout.write).toBe(original);
  });

  it("restores the stream when the callback throws", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const original = process.stdout.write;

    await expect(
      withStdoutSuppressed(async () => {
        throw new Error("nope");
      }),
    ).rejects.toThrow("nope");

    expect(process.stdout.write).toBe(original);
  });

  it("only redirects writes inside the suppressed async context", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });

    const suppressedTask = withStdoutSuppressed(async () => {
      process.stdout.write("suppressed\n");
      await gate;
    });

    process.stdout.write("outside\n");
    resolveGate();
    await suppressedTask;

    expect(stderr).toHaveBeenCalledWith("suppressed\n");
    expect(stderr).not.toHaveBeenCalledWith("outside\n");
    expect(stdout).toHaveBeenCalledWith("outside\n");
    expect(stdout).not.toHaveBeenCalledWith("suppressed\n");
  });
});

describe("resolveCraftEntry", () => {
  it("uses the ./generate export when the installed craft has one", () => {
    const resolve = (id: string): string => `/craft/${id}`;

    expect(resolveCraftEntry("file:///project/index.js", resolve)).toBe(
      "/craft/@apical-ts/craft/generate",
    );
  });

  it("falls back to dist/generate.mjs when craft ships no exports map", async () => {
    const installed = await tempDir();
    await mkdir(path.join(installed, "dist"), { recursive: true });
    await writeFile(
      path.join(installed, "dist", "generate.mjs"),
      "export const generate = () => {};\n",
      "utf8",
    );
    const manifest = path.join(installed, "package.json");
    const resolve = (id: string): string => {
      if (id.endsWith("package.json")) {
        return manifest;
      }
      throw new Error("no ./generate export");
    };

    expect(resolveCraftEntry("file:///project/index.js", resolve)).toBe(
      path.join(installed, "dist", "generate.mjs"),
    );
  });

  it("explains what to install when craft is missing", () => {
    const resolve = (): string => {
      throw new Error("MODULE_NOT_FOUND");
    };

    expect(() =>
      resolveCraftEntry("file:///project/index.js", resolve),
    ).toThrow(/Install @apical-ts\/craft next to @apical-ts\/content-mapper/);
  });
});

describe("in-memory content option", () => {
  it("generates from options.content without reading disk and hits cache once saved", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const diskContent = [
      "openapi: 3.0.4",
      "info: { title: Disk, version: 1.0.0 }",
      "paths:",
      "  /disk:",
      "    get:",
      "      operationId: diskOp",
      '      responses: { "200": { description: ok } }',
      "",
    ].join("\n");
    const memoryContent = diskContent
      .replace("Disk", "Memory")
      .replace("/disk", "/memory")
      .replace("diskOp", "memoryOp");
    const spec = await specFile(directory, diskContent);

    const generate = vi.fn(async (input: GenerateInput) => {
      expect(input.input).toBe(spec);
      expect(input.inputContent).toBe(memoryContent);
      await mkdir(path.join(input.output, "client"), { recursive: true });
      await writeFile(
        path.join(input.output, "client", "index.ts"),
        "export const memoryOp = () => {};\n",
        "utf8",
      );
      await writeFile(
        path.join(input.output, "client", "runtime.ts"),
        "export const globalConfig = {};\n",
        "utf8",
      );
    });

    const first = await buildVirtualModuleWithDeps(spec, {
      cacheDir,
      content: memoryContent,
      generate,
    });
    expect(generate).toHaveBeenCalledTimes(1);
    const expectedOutDir = cacheDirFor(cacheDir, spec, memoryContent);
    expect(first.code).toContain(
      moduleSpecifier(spec, path.join(expectedOutDir, "client", "index.ts")),
    );

    // Saving the exact same content to disk reuses the already-published cache.
    await writeFile(spec, memoryContent, "utf8");
    const second = await buildVirtualModuleWithDeps(spec, {
      cacheDir,
      generate,
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(second.code).toBe(first.code);
  });

  it("handles concurrent calls with options.content while disk stays unchanged", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const spec = await specFile(
      directory,
      "openapi: 3.0.4\ninfo: { title: Disk, version: 1.0.0 }\npaths: {}\n",
    );
    const memoryContent = [
      "openapi: 3.0.4",
      "info: { title: Concurrent, version: 1.0.0 }",
      "paths:",
      "  /ping:",
      "    get:",
      "      operationId: ping",
      '      responses: { "200": { description: ok } }',
      "",
    ].join("\n");

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let started = 0;

    const generate = vi.fn(async (input: GenerateInput) => {
      started += 1;
      if (started === 1) {
        await gate;
      }
      await mkdir(path.join(input.output, "client"), { recursive: true });
      await writeFile(
        path.join(input.output, "client", "index.ts"),
        "export const ping = () => {};\n",
        "utf8",
      );
      await writeFile(
        path.join(input.output, "client", "runtime.ts"),
        "export const globalConfig = {};\n",
        "utf8",
      );
    });

    const p1 = buildVirtualModule(spec, {
      cacheDir,
      content: memoryContent,
      generate,
    });
    const p2 = buildVirtualModule(spec, {
      cacheDir,
      content: memoryContent,
      generate,
    });

    await vi.waitFor(() => expect(started).toBe(1));
    releaseFirst();

    const [m1, m2] = await Promise.all([p1, p2]);
    expect(m1).toBe(m2);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("resolves external $refs relative to specPath via the real pipeline when content differs from disk", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    await mkdir(path.join(directory, "schemas"), { recursive: true });
    await writeFile(
      path.join(directory, "schemas", "pet.yaml"),
      [
        "components:",
        "  schemas:",
        "    Pet:",
        "      type: object",
        "      required: [id]",
        "      properties:",
        "        id: { type: string }",
      ].join("\n"),
      "utf8",
    );

    const spec = await specFile(
      directory,
      "openapi: 3.0.4\ninfo: { title: Disk, version: 1.0.0 }\npaths: {}\n",
    );
    const memoryContent = [
      "openapi: 3.0.4",
      "info: { title: Live, version: 1.0.0 }",
      "paths:",
      "  /pets:",
      "    get:",
      "      operationId: getLivePets",
      "      responses:",
      '        "200":',
      "          description: ok",
      "          content:",
      "            application/json:",
      "              schema:",
      '                $ref: "./schemas/pet.yaml#/components/schemas/Pet"',
      "",
    ].join("\n");

    const result = await buildVirtualModuleWithDeps(spec, {
      cacheDir,
      content: memoryContent,
    });
    expect(result.watchFiles).toEqual([
      spec,
      path.join(directory, "schemas", "pet.yaml"),
    ]);

    const outDir = await ensureGenerated(spec, {
      cacheDir,
      content: memoryContent,
    });
    const clientIndex = await readFile(
      path.join(outDir, "client", "index.ts"),
      "utf8",
    );
    expect(clientIndex).toContain("getLivePets");
  });

  it("handles non-OpenAPI and invalid OpenAPI in-memory content without touching disk", async () => {
    const directory = await tempDir();
    const cacheDir = await tempDir();
    const missingSpec = path.join(directory, "unsaved.yaml");

    const textModule = await buildVirtualModule(missingSpec, {
      cacheDir,
      content: "port: 3000\n",
    });
    expect(textModule).toBe('export default "port: 3000\\n";\n');

    await expect(
      buildVirtualModule(missingSpec, {
        cacheDir,
        content: "openapi: 3.0.4\npaths: [invalid\n",
      }),
    ).rejects.toThrow();
  });
});
