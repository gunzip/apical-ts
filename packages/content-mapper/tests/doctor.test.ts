import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { formatDoctorReport, runDoctor } from "../src/doctor.js";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "cm-doctor-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function writeHealthyPackageDeps(dir: string) {
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({
      dependencies: {
        "@standard-schema/spec": "^1.0.0",
        zod: "^4.0.0",
      },
      devDependencies: {
        "@apical-ts/content-mapper": "^0.2.0",
        typescript: "7.1.1-rc",
      },
      scripts: {
        typecheck: "tsc --noEmit --runExternalCode",
      },
    }),
    "utf8",
  );
}

describe("runDoctor", () => {
  it("passes on a healthy project using the @apical-ts/content-mapper/tsconfig preset", async () => {
    await writeHealthyPackageDeps(tempDir);
    const nmScope = path.join(tempDir, "node_modules", "@apical-ts");
    await mkdir(nmScope, { recursive: true });
    await symlink(PACKAGE_ROOT, path.join(nmScope, "content-mapper"));

    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          moduleResolution: "nodenext",
        },
        extends: "@apical-ts/content-mapper/tsconfig",
      }),
      "utf8",
    );
    await writeFile(path.join(tempDir, ".gitignore"), ".apical\n", "utf8");

    const report = runDoctor({ cwd: tempDir, nodeVersion: "24.14.1" });
    expect(report.ok).toBe(true);
    expect(report.summary.fail).toBe(0);
    expect(report.summary.warn).toBe(0);
  });

  it("passes on a healthy project with explicit contentMappers and custom cacheDir", async () => {
    await writeHealthyPackageDeps(tempDir);
    await writeFile(path.join(tempDir, "TaxCode.ts"), "export {};\n", "utf8");
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          allowImportingTsExtensions: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          noEmit: true,
        },
        contentMappers: [
          {
            extensions: [".yaml", ".yml"],
            options: {
              cacheDir: "./.cache/apical",
              extraProps: "strict",
              formatOverrides: { "tax-code": "./TaxCode.ts#TaxCode" },
              includeRoutes: true,
            },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      path.join(tempDir, ".gitignore"),
      ".cache/apical/\n",
      "utf8",
    );

    const report = runDoctor({ cwd: tempDir, nodeVersion: "24.0.0" });
    expect(report.ok).toBe(true);
    expect(report.summary.warn).toBe(0);
  });

  it("reports failures for old Node, missing/outdated deps, missing allowImportingTsExtensions, and .json extension", async () => {
    await writeFile(
      path.join(tempDir, "package.json"),
      JSON.stringify({
        dependencies: { zod: "^3.23.0" },
        devDependencies: { typescript: "^5.8.0" },
        scripts: { typecheck: "tsc --noEmit" },
      }),
      "utf8",
    );
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          moduleResolution: "node10",
        },
        contentMappers: [
          {
            extensions: [".json"],
            options: { bogus: true },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );

    const report = runDoctor({ cwd: tempDir, nodeVersion: "22.12.0" });
    expect(report.ok).toBe(false);

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get("node")?.status).toBe("fail");
    expect(byId.get("dep.typescript")?.status).toBe("fail");
    expect(byId.get("dep.zod")?.status).toBe("fail");
    expect(byId.get("dep.standard-schema")?.status).toBe("fail");
    expect(byId.get("contentMappers.extensions")?.status).toBe("fail");
    expect(byId.get("contentMappers.extensions")?.message).toContain("TS18066");
    expect(byId.get("contentMappers.options")?.status).toBe("fail");
    expect(byId.get("compilerOptions.allowImportingTsExtensions")?.status).toBe(
      "fail",
    );
    expect(byId.get("compilerOptions.emitMode")?.status).toBe("fail");
    expect(byId.get("compilerOptions.moduleResolution")?.status).toBe("warn");
    expect(byId.get("gitignore")?.status).toBe("warn");
    expect(byId.get("scripts.tsc")?.status).toBe("warn");

    const text = formatDoctorReport(report);
    expect(text).toContain("[FAIL]");
    expect(text).toContain("[WARN]");
    expect(text).toContain("Summary:");
  });

  it("checks installed node_modules package versions when present", async () => {
    await writeHealthyPackageDeps(tempDir);
    const tsNm = path.join(tempDir, "node_modules", "typescript");
    await mkdir(tsNm, { recursive: true });
    await writeFile(
      path.join(tsNm, "package.json"),
      JSON.stringify({ name: "typescript", version: "7.0.2" }),
      "utf8",
    );
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { allowImportingTsExtensions: true, noEmit: true },
        contentMappers: [
          { extensions: [".yaml"], package: "@apical-ts/content-mapper" },
        ],
      }),
      "utf8",
    );

    const report = runDoctor({ cwd: tempDir, nodeVersion: "24.0.0" });
    expect(report.checks.find((c) => c.id === "dep.typescript")?.status).toBe(
      "fail",
    );
  });

  it("handles solution-style tsconfig with configured and unconfigured references", async () => {
    await writeHealthyPackageDeps(tempDir);
    await writeFile(path.join(tempDir, ".gitignore"), ".apical\n", "utf8");
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.app.json" }],
      }),
      "utf8",
    );
    await writeFile(
      path.join(tempDir, "tsconfig.app.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
      "utf8",
    );

    const failing = runDoctor({ cwd: tempDir, nodeVersion: "24.0.0" });
    expect(failing.ok).toBe(false);
    expect(
      failing.checks.find((c) => c.id === "tsconfig.solution")?.status,
    ).toBe("fail");

    await writeFile(
      path.join(tempDir, "tsconfig.app.json"),
      JSON.stringify({
        compilerOptions: { allowImportingTsExtensions: true, noEmit: true },
        contentMappers: [
          { extensions: [".yaml"], package: "@apical-ts/content-mapper" },
        ],
      }),
      "utf8",
    );

    const passing = runDoctor({ cwd: tempDir, nodeVersion: "24.0.0" });
    expect(passing.ok).toBe(true);
    expect(
      passing.checks.find((c) => c.id === "tsconfig.solution")?.status,
    ).toBe("pass");
  });

  it("warns when formatOverrides points to a missing local file and fails on invalid option values", async () => {
    await writeHealthyPackageDeps(tempDir);
    await writeFile(path.join(tempDir, ".gitignore"), ".apical\n", "utf8");
    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { allowImportingTsExtensions: true, noEmit: true },
        contentMappers: [
          {
            extensions: [".yaml"],
            options: {
              formatOverrides: { "tax-code": "./missing.ts#TaxCode" },
            },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );

    const missingTarget = runDoctor({ cwd: tempDir, nodeVersion: "24.0.0" });
    expect(missingTarget.ok).toBe(true);
    expect(
      missingTarget.checks.find((c) => c.id === "contentMappers.options")
        ?.status,
    ).toBe("warn");

    await writeFile(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { allowImportingTsExtensions: true, noEmit: true },
        contentMappers: [
          {
            extensions: [".yaml"],
            options: { extraProps: "bogus" },
            package: "@apical-ts/content-mapper",
          },
        ],
      }),
      "utf8",
    );

    const invalidOption = runDoctor({ cwd: tempDir, nodeVersion: "24.0.0" });
    expect(invalidOption.ok).toBe(false);
    expect(
      invalidOption.checks.find((c) => c.id === "contentMappers.options")
        ?.status,
    ).toBe("fail");
  });

  it("recognizes .apical ignored in a monorepo ancestor .gitignore up to .git root", async () => {
    const subApp = path.join(tempDir, "apps", "web");
    await mkdir(path.join(tempDir, ".git"), { recursive: true });
    await mkdir(subApp, { recursive: true });
    await writeFile(path.join(tempDir, ".gitignore"), ".apical\n", "utf8");
    await writeHealthyPackageDeps(subApp);
    await writeFile(
      path.join(subApp, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { allowImportingTsExtensions: true, noEmit: true },
        contentMappers: [
          { extensions: [".yaml"], package: "@apical-ts/content-mapper" },
        ],
      }),
      "utf8",
    );

    const report = runDoctor({ cwd: subApp, nodeVersion: "24.0.0" });
    expect(report.ok).toBe(true);
    expect(report.summary.warn).toBe(0);
    expect(report.checks.find((c) => c.id === "gitignore")?.status).toBe(
      "pass",
    );
  });
});
