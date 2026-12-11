import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli-runner.js";
import { parseJsonc } from "../src/jsonc.js";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "cm-cli-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function createIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    err,
    out,
    stderr: (line: string) => err.push(line),
    stdout: (line: string) => out.push(line),
  };
}

describe("runCli", () => {
  it("prints help and version", async () => {
    const ioHelp = createIo();
    expect(await runCli(["--help"], ioHelp)).toBe(0);
    expect(ioHelp.out.join("\n")).toContain("Usage: apical-content-mapper");

    const ioEmpty = createIo();
    expect(await runCli([], ioEmpty)).toBe(0);
    expect(ioEmpty.out.join("\n")).toContain("Commands:");

    const ioVer = createIo();
    expect(await runCli(["--version"], ioVer)).toBe(0);
    expect(ioVer.out[0]).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("rejects unknown flags, unknown commands, and invalid --extra-props", async () => {
    const ioFlag = createIo();
    expect(await runCli(["init", "--bogus"], ioFlag)).toBe(1);
    expect(ioFlag.err.join("\n")).toContain("--bogus");

    const ioCmd = createIo();
    expect(await runCli(["unknown"], ioCmd)).toBe(1);
    expect(ioCmd.err.join("\n")).toContain('Unknown command "unknown"');

    const ioProps = createIo();
    expect(
      await runCli(["init", "--yes", "--extra-props", "nope"], ioProps),
    ).toBe(1);
    expect(ioProps.err.join("\n")).toContain("Invalid --extra-props");

    const ioExtraPositional = createIo();
    expect(await runCli(["init", "extra"], ioExtraPositional)).toBe(1);
    expect(ioExtraPositional.err.join("\n")).toContain("Unexpected argument");
  });

  it("handles --dry-run, --no-extends, --no-gitignore, --no-scripts, --cache-dir, and --tsconfig", async () => {
    const customConfig = path.join(tempDir, "tsconfig.app.json");
    await writeFile(customConfig, "{}", "utf8");

    const ioDry = createIo();
    expect(
      await runCli(
        [
          "init",
          "--yes",
          "--dry-run",
          "--no-extends",
          "--no-gitignore",
          "--no-scripts",
          "--cache-dir",
          "./.cache",
          "--include-server",
          "--tsconfig",
          "tsconfig.app.json",
          "--cwd",
          tempDir,
        ],
        { ...ioDry, nodeVersion: "24.0.0" },
      ),
    ).toBe(0);
    expect(ioDry.out.join("\n")).toContain("dry run");
    expect(await readFile(customConfig, "utf8")).toBe("{}");
  });

  it("rejects invalid interactive extraProps input and supports interactive includeServer", async () => {
    const invalidAnswers = ["invalid"];
    const ioInvalid = createIo();
    expect(
      await runCli(["init", "--cwd", tempDir], {
        ...ioInvalid,
        ask: async () => invalidAnswers.shift() ?? "",
        isTTY: true,
        nodeVersion: "24.0.0",
      }),
    ).toBe(1);
    expect(ioInvalid.err.join("\n")).toContain("Invalid --extra-props");

    const serverAnswers = ["", "n", "yes"];
    const ioServer = createIo();
    expect(
      await runCli(["init", "--cwd", tempDir], {
        ...ioServer,
        ask: async () => serverAnswers.shift() ?? "",
        isTTY: true,
        nodeVersion: "24.0.0",
      }),
    ).toBe(0);
    expect(
      parseJsonc(await readFile(path.join(tempDir, "tsconfig.json"), "utf8")),
    ).toMatchObject({
      contentMappers: [
        {
          options: { includeServer: true },
          package: "@apical-ts/content-mapper",
        },
      ],
    });
  });

  it("supports interactive init prompts when isTTY is true and --yes is omitted", async () => {
    const answers = ["strict", "y", "n"];
    const io = createIo();
    const code = await runCli(["init", "--cwd", tempDir], {
      ...io,
      ask: async () => answers.shift() ?? "",
      isTTY: true,
      nodeVersion: "24.0.0",
    });

    expect(code).toBe(0);
    const parsed = parseJsonc(
      await readFile(path.join(tempDir, "tsconfig.json"), "utf8"),
    );
    expect(parsed).toEqual({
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
            extraProps: "strict",
            includeRoutes: true,
          },
          package: "@apical-ts/content-mapper",
        },
      ],
    });
  });

  it("runs end-to-end init followed by doctor in a fresh project", async () => {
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
        },
      }),
      "utf8",
    );
    const nmScope = path.join(tempDir, "node_modules", "@apical-ts");
    await mkdir(nmScope, { recursive: true });
    // Point @apical-ts/content-mapper package directory so tsconfig preset resolves.
    const { symlink } = await import("node:fs/promises");
    await symlink(
      path.resolve(import.meta.dirname, ".."),
      path.join(nmScope, "content-mapper"),
    );

    const initIo = createIo();
    expect(
      await runCli(["init", "--yes", "--cwd", tempDir], {
        ...initIo,
        isTTY: false,
        nodeVersion: "24.0.0",
      }),
    ).toBe(0);

    const doctorIo = createIo();
    const doctorCode = await runCli(["doctor", "--cwd", tempDir], {
      ...doctorIo,
      nodeVersion: "24.0.0",
    });
    expect(doctorCode).toBe(0);
    expect(doctorIo.out.join("\n")).toContain("0 failed");
  });

  it("returns exit code 1 from doctor when setup is incomplete", async () => {
    const io = createIo();
    const code = await runCli(["doctor", "--cwd", tempDir], {
      ...io,
      nodeVersion: "24.0.0",
    });
    expect(code).toBe(1);
    expect(io.out.join("\n")).toContain("[FAIL]");
  });
});
