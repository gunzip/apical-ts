import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseJsonc } from "../src/jsonc.js";
import {
  detectProject,
  formatInitResult,
  PRESET_EXTENDS_SPECIFIER,
  runInit,
} from "../src/init.js";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "cm-init-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("detectProject", () => {
  it("detects pnpm, vite, and dependency statuses", async () => {
    await writeFile(path.join(tempDir, "pnpm-lock.yaml"), "", "utf8");
    await writeFile(
      path.join(tempDir, "vite.config.ts"),
      "export default {};\n",
      "utf8",
    );
    await writeFile(
      path.join(tempDir, "package.json"),
      JSON.stringify({
        dependencies: {
          "@standard-schema/spec": "^1.0.0",
          zod: "^4.0.0",
        },
        devDependencies: {
          "@apical-ts/content-mapper": "^0.2.0",
          typescript: "7.1.1-rc",
          vite: "^6.0.0",
        },
      }),
      "utf8",
    );

    const detected = detectProject(tempDir, { nodeVersion: "24.14.1" });
    expect(detected.packageManager).toBe("pnpm");
    expect(detected.bundlers).toEqual(["vite"]);
    expect(detected.nodeVersionOk).toBe(true);
    expect(detected.dependencies.every((d) => d.status === "ok")).toBe(true);
  });

  it("detects solution-style tsconfig.json and selects tsconfig.app.json", async () => {
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [
          { path: "./tsconfig.node.json" },
          { path: "./tsconfig.app.json" },
        ],
      }),
      "utf8",
    );
    await writeFile(path.join(tempDir, "tsconfig.node.json"), "{}", "utf8");
    await writeFile(path.join(tempDir, "tsconfig.app.json"), "{}", "utf8");

    const detected = detectProject(tempDir);
    expect(detected.targetTsconfigPath).toBe(
      path.join(tempDir, "tsconfig.app.json"),
    );
    expect(detected.solutionStyleNote).toContain("tsconfig.app.json");
  });
});

describe("runInit", () => {
  it("creates tsconfig.json extending preset, .gitignore, and typecheck script in a fresh Node project", async () => {
    await writeFile(
      path.join(tempDir, "package.json"),
      JSON.stringify({ name: "my-app", type: "module" }, null, 2),
      "utf8",
    );

    const result = await runInit({ cwd: tempDir, nodeVersion: "24.0.0" });
    const tsconfig = parseJsonc(
      await readFile(path.join(tempDir, "tsconfig.json"), "utf8"),
    );
    expect(tsconfig).toEqual({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
      },
      extends: PRESET_EXTENDS_SPECIFIER,
    });

    expect(await readFile(path.join(tempDir, ".gitignore"), "utf8")).toBe(
      ".apical\n",
    );
    const pkg = JSON.parse(
      await readFile(path.join(tempDir, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts["typecheck"]).toBe("tsc --noEmit --runExternalCode");
    expect(result.installCommands).toEqual([
      "npm install @apical-ts/content-mapper zod@^4 @standard-schema/spec",
      "npm install -D typescript@rc",
    ]);
    expect(result.nextSteps.some((s) => s.includes("--import"))).toBe(true);

    // Re-running init is idempotent.
    const second = await runInit({ cwd: tempDir, nodeVersion: "24.0.0" });
    expect(second.actions.every((a) => a.action === "unchanged")).toBe(true);
  });

  it("preserves JSONC comments and existing extends strings/arrays when patching", async () => {
    const tsconfigPath = path.join(tempDir, "tsconfig.json");
    await writeFile(
      tsconfigPath,
      `{
  // Keep this comment
  "extends": "@tsconfig/node24/tsconfig.json",
  "compilerOptions": {
    "strict": true
  }
}
`,
      "utf8",
    );

    await runInit({ cwd: tempDir });
    const updatedText = await readFile(tsconfigPath, "utf8");
    expect(updatedText).toContain("// Keep this comment");
    expect(parseJsonc(updatedText)).toEqual({
      compilerOptions: { strict: true },
      extends: ["@tsconfig/node24/tsconfig.json", PRESET_EXTENDS_SPECIFIER],
    });
  });

  it("writes explicit contentMappers with options and preserves existing mappers", async () => {
    const tsconfigPath = path.join(tempDir, "tsconfig.json");
    await writeFile(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: { strict: true },
          contentMappers: [{ extensions: [".vue"], package: "vize" }],
        },
        null,
        2,
      ),
      "utf8",
    );

    await runInit({
      cacheDir: "./.cache/apical",
      cwd: tempDir,
      extraProps: "strict",
      includeRoutes: true,
      includeServer: true,
    });

    const parsed = parseJsonc(await readFile(tsconfigPath, "utf8"));
    expect(parsed).toEqual({
      compilerOptions: {
        allowImportingTsExtensions: true,
        noEmit: true,
        strict: true,
      },
      contentMappers: [
        { extensions: [".vue"], package: "vize" },
        {
          extensions: [".yaml", ".yml"],
          options: {
            cacheDir: "./.cache/apical",
            extraProps: "strict",
            includeRoutes: true,
            includeServer: true,
          },
          package: "@apical-ts/content-mapper",
        },
      ],
    });
    expect(await readFile(path.join(tempDir, ".gitignore"), "utf8")).toBe(
      ".cache/apical\n",
    );
  });

  it("supports --no-extends and updates existing typecheck script without duplicating flags", async () => {
    await writeFile(path.join(tempDir, "pnpm-lock.yaml"), "", "utf8");
    await writeFile(
      path.join(tempDir, "tsup.config.ts"),
      "export default {};\n",
      "utf8",
    );
    await writeFile(
      path.join(tempDir, "package.json"),
      JSON.stringify(
        {
          devDependencies: { tsup: "^8.0.0" },
          scripts: {
            check: "tsc --noEmit",
          },
        },
        null,
        4,
      ),
      "utf8",
    );

    const res = await runInit({ cwd: tempDir, useExtends: false });
    const tsconfig = parseJsonc(
      await readFile(path.join(tempDir, "tsconfig.json"), "utf8"),
    );
    expect(tsconfig).toEqual({
      compilerOptions: {
        allowImportingTsExtensions: true,
        module: "esnext",
        moduleResolution: "bundler",
        noEmit: true,
      },
      contentMappers: [
        {
          extensions: [".yaml", ".yml"],
          package: "@apical-ts/content-mapper",
        },
      ],
    });
    const pkg = JSON.parse(
      await readFile(path.join(tempDir, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts["check"]).toBe("tsc --noEmit --runExternalCode");
    expect(res.nextSteps.some((s) => s.includes("apicalOas()"))).toBe(true);
    expect(res.installCommands[0]).toContain("pnpm add");
  });

  it("supports dryRun without writing files and prints readable summary", async () => {
    const result = await runInit({
      cwd: tempDir,
      dryRun: true,
      nodeVersion: "22.0.0",
    });
    expect(existsSync(path.join(tempDir, "tsconfig.json"))).toBe(false);
    expect(existsSync(path.join(tempDir, ".gitignore"))).toBe(false);

    const formatted = formatInitResult(result);
    expect(formatted).toContain("dry run");
    expect(formatted).toContain("create");
    expect(formatted).toContain("Upgrade Node.js to >=24.0.0");
  });

  it("updates existing apical entry options while preserving custom extensions and formatOverrides", async () => {
    const subDir = path.join(tempDir, "apps", "api");
    await mkdir(subDir, { recursive: true });
    await writeFile(
      path.join(subDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          allowImportingTsExtensions: true,
          emitDeclarationOnly: true,
        },
        contentMappers: [
          {
            extensions: [".openapi.yaml"],
            options: {
              formatOverrides: { "tax-code": "./src/TaxCode.ts#TaxCode" },
            },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );

    await runInit({
      cwd: subDir,
      extraProps: "strict",
      gitignore: false,
      scripts: false,
    });

    expect(
      parseJsonc(await readFile(path.join(subDir, "tsconfig.json"), "utf8")),
    ).toEqual({
      compilerOptions: {
        allowImportingTsExtensions: true,
        emitDeclarationOnly: true,
      },
      contentMappers: [
        {
          extensions: [".openapi.yaml"],
          options: {
            extraProps: "strict",
            formatOverrides: { "tax-code": "./src/TaxCode.ts#TaxCode" },
          },
          package: "@apical-ts/content-mapper",
        },
      ],
    });
    expect(existsSync(path.join(subDir, ".gitignore"))).toBe(false);
  });
});
