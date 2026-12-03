import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildFacade,
  buildVirtualModule,
  cacheKey,
  craftVersion,
  defaultCacheRoot,
  ensureGenerated,
  resolveCraftEntry,
  withStdoutSuppressed,
  type GenerateFn,
  type GenerateInput,
} from "../src/generator.js";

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

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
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
});

describe("defaultCacheRoot", () => {
  it("puts the cache next to the spec", () => {
    vi.stubEnv("APICAL_CACHE_DIR", "");

    expect(defaultCacheRoot("/app/specs/petstore.yaml")).toBe(
      "/app/specs/.apical",
    );
  });

  it("honours APICAL_CACHE_DIR", () => {
    vi.stubEnv("APICAL_CACHE_DIR", "/tmp/apical-cache");

    expect(defaultCacheRoot("/app/specs/petstore.yaml")).toBe(
      "/tmp/apical-cache",
    );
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

  it("clears staging directories left by an interrupted run", async () => {
    const directory = await tempDir();
    const spec = await specFile(directory, "openapi: 3.0.4\n");
    const stale = path.join(
      directory,
      `${cacheKey("openapi: 3.0.4\n")}.staging-42-1`,
    );
    await mkdir(stale, { recursive: true });

    await ensureGenerated(spec, {
      cacheDir: directory,
      generate: fakeGenerate(),
    });

    await expect(stat(stale)).rejects.toThrow();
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
});

describe("buildFacade", () => {
  it("re-exports the client, the schemas and the runtime config", () => {
    const facade = buildFacade(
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

  it("serves a fragment as its own text, so split specs still compile", async () => {
    const directory = await tempDir();
    const content = "Pet:\n  type: object\n";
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
    const spec = await specFile(directory, "components: {}\n");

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
    expect(module).not.toContain("export default");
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
