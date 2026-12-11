import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { formatDoctorReport, runDoctor } from "./doctor.js";
import { formatInitResult, runInit, type InitOptions } from "./init.js";
import type { ExtraPropsMode } from "./options.js";

export interface CliDependencies {
  ask?: (question: string) => Promise<string>;
  cwd?: string;
  isTTY?: boolean;
  nodeVersion?: string;
  stderr?: (line: string) => void;
  stdout?: (line: string) => void;
}

const VALID_EXTRA_PROPS = new Set<ExtraPropsMode>(["strip", "loose", "strict"]);
const require = createRequire(import.meta.url);

function packageVersion(): string {
  try {
    const manifest = require("../package.json") as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const HELP_TEXT = [
  "Usage: apical-content-mapper <command> [options]",
  "",
  "Commands:",
  "  init      Configure tsconfig.json, .gitignore, and scripts for OpenAPI imports",
  "  doctor    Verify Node, dependencies, tsconfig.json, and project setup",
  "",
  "Init options:",
  "  -y, --yes                 Skip interactive prompts and accept defaults",
  "  --dry-run                 Preview planned changes without modifying files",
  "  --cwd <path>              Target project directory (default: current directory)",
  "  --tsconfig <path>         Path to a specific tsconfig.json",
  "  --no-extends              Write explicit contentMappers instead of extending preset",
  "  --no-gitignore            Skip updating .gitignore",
  "  --no-scripts              Skip updating package.json typecheck scripts",
  "  --extra-props <mode>      Object schema mode: strip | loose | strict",
  "  --include-routes          Re-export route metadata under the routes namespace",
  "  --include-server          Re-export server handlers under the server namespace",
  "  --cache-dir <dir>         Custom cache root directory",
  "",
  "Doctor options:",
  "  --cwd <path>              Target project directory (default: current directory)",
  "  --tsconfig <path>         Path to a specific tsconfig.json",
  "",
  "General options:",
  "  -h, --help                Show this help message",
  "  -v, --version             Show package version",
].join("\n");

async function defaultAsk(question: string): Promise<string> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function parseBooleanAnswer(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  return normalized === "y" || normalized === "yes";
}

function parseExtraPropsValue(raw: string): ExtraPropsMode {
  const normalized = raw.trim().toLowerCase() as ExtraPropsMode;
  if (!VALID_EXTRA_PROPS.has(normalized)) {
    throw new Error(
      `Invalid --extra-props value "${raw}". Expected "strip", "loose", or "strict".`,
    );
  }
  return normalized;
}

/**
 * Executes the `@apical-ts/content-mapper` CLI (`init`, `doctor`, `--help`,
 * `--version`) and returns a process exit code.
 */
export async function runCli(
  argv: string[],
  deps: CliDependencies = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const baseCwd = deps.cwd ?? process.cwd();

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      allowNegative: true,
      allowPositionals: true,
      args: argv,
      options: {
        "cache-dir": { type: "string" },
        cwd: { type: "string" },
        "dry-run": { type: "boolean" },
        extends: { type: "boolean" },
        "extra-props": { type: "string" },
        gitignore: { type: "boolean" },
        help: { short: "h", type: "boolean" },
        "include-routes": { type: "boolean" },
        "include-server": { type: "boolean" },
        scripts: { type: "boolean" },
        tsconfig: { type: "string" },
        version: { short: "v", type: "boolean" },
        yes: { short: "y", type: "boolean" },
      },
      strict: true,
    });
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    stderr('Run "apical-content-mapper --help" for usage.');
    return 1;
  }

  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (values["version"] === true) {
    stdout(packageVersion());
    return 0;
  }
  if (values["help"] === true || parsed.positionals.length === 0) {
    stdout(HELP_TEXT);
    return 0;
  }

  const [command, ...rest] = parsed.positionals;
  if (rest.length > 0) {
    stderr(`Unexpected argument(s): ${rest.join(" ")}`);
    return 1;
  }

  const targetCwd =
    typeof values["cwd"] === "string"
      ? path.resolve(baseCwd, values["cwd"])
      : baseCwd;
  const tsconfig =
    typeof values["tsconfig"] === "string" ? values["tsconfig"] : undefined;

  if (command === "doctor") {
    const report = runDoctor({
      cwd: targetCwd,
      ...(deps.nodeVersion !== undefined
        ? { nodeVersion: deps.nodeVersion }
        : {}),
      ...(tsconfig !== undefined ? { tsconfig } : {}),
    });
    stdout(formatDoctorReport(report));
    return report.ok ? 0 : 1;
  }

  if (command === "init") {
    let extraProps: ExtraPropsMode | undefined;
    if (typeof values["extra-props"] === "string") {
      try {
        extraProps = parseExtraPropsValue(values["extra-props"]);
      } catch (error) {
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    let includeRoutes = values["include-routes"] === true ? true : undefined;
    let includeServer = values["include-server"] === true ? true : undefined;

    const interactive =
      (deps.isTTY ?? Boolean(process.stdout.isTTY)) && values["yes"] !== true;
    if (interactive) {
      const ask = deps.ask ?? defaultAsk;
      if (extraProps === undefined) {
        const answer = await ask(
          "Additional object properties mode [strip/loose/strict] (strip): ",
        );
        if (answer.trim()) {
          try {
            const chosen = parseExtraPropsValue(answer);
            if (chosen !== "strip") {
              extraProps = chosen;
            }
          } catch (error) {
            stderr(error instanceof Error ? error.message : String(error));
            return 1;
          }
        }
      }
      if (includeRoutes === undefined) {
        const answer = await ask("Include route metadata namespace? [y/N]: ");
        if (parseBooleanAnswer(answer)) {
          includeRoutes = true;
        }
      }
      if (includeServer === undefined) {
        const answer = await ask("Include server handlers namespace? [y/N]: ");
        if (parseBooleanAnswer(answer)) {
          includeServer = true;
        }
      }
    }

    const initOptions: InitOptions = {
      cwd: targetCwd,
      ...(typeof values["cache-dir"] === "string"
        ? { cacheDir: values["cache-dir"] }
        : {}),
      ...(values["dry-run"] === true ? { dryRun: true } : {}),
      ...(values["extends"] === false ? { useExtends: false } : {}),
      ...(extraProps !== undefined ? { extraProps } : {}),
      ...(values["gitignore"] === false ? { gitignore: false } : {}),
      ...(includeRoutes === true ? { includeRoutes: true } : {}),
      ...(includeServer === true ? { includeServer: true } : {}),
      ...(deps.nodeVersion !== undefined
        ? { nodeVersion: deps.nodeVersion }
        : {}),
      ...(values["scripts"] === false ? { scripts: false } : {}),
      ...(tsconfig !== undefined ? { tsconfig } : {}),
    };

    try {
      const result = await runInit(initOptions);
      stdout(formatInitResult(result));
      return 0;
    } catch (error) {
      stderr(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }

  stderr(`Unknown command "${command}".`);
  stderr('Run "apical-content-mapper --help" for usage.');
  return 1;
}
