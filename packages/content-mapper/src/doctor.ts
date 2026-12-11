import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  detectProject,
  findInstalledPackageVersion,
  isNodeVersionSupported,
  isTypeScriptVersionSupported,
  isZodVersionSupported,
} from "./init.js";
import { normalizeGeneratorOptions, type GeneratorOptions } from "./options.js";
import {
  CONTENT_MAPPER_PACKAGE_NAME,
  extractApicalMapperEntry,
  resolveTsconfigChain,
  resolveTsconfigReferences,
  type ResolvedTsconfig,
} from "./tsconfig.js";

type DoctorCheckStatus = "pass" | "warn" | "fail";

interface DoctorCheck {
  id: string;
  message: string;
  status: DoctorCheckStatus;
  suggestion?: string;
}

export interface DoctorOptions {
  cwd?: string;
  nodeVersion?: string;
  tsconfig?: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  cwd: string;
  ok: boolean;
  summary: {
    fail: number;
    pass: number;
    warn: number;
  };
}

const KNOWN_MAPPER_OPTION_KEYS = new Set([
  "baseDir",
  "cacheDir",
  "extraProps",
  "formatOverrides",
  "includeRoutes",
  "includeServer",
]);

const LEGACY_MODULE_RESOLUTION = new Set(["node", "node10", "classic"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPackageJson(cwd: string): Record<string, unknown> | undefined {
  const pkgPath = path.join(cwd, "package.json");
  if (!existsSync(pkgPath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isGitignoreIgnored(
  cwd: string,
  expectedEntry: string,
): { matchedFile?: string; status: "ignored" | "missing" | "unignored" } {
  const normalizedExpected = expectedEntry
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");

  let current = path.resolve(cwd);
  let sawAnyGitignore = false;

  for (;;) {
    const gitignorePath = path.join(current, ".gitignore");
    if (existsSync(gitignorePath)) {
      sawAnyGitignore = true;
      const relPrefix = path.relative(current, cwd);
      const relTarget =
        relPrefix && !relPrefix.startsWith("..")
          ? path.posix.join(...relPrefix.split(path.sep), normalizedExpected)
          : normalizedExpected;
      const lines = readFileSync(gitignorePath, "utf8").split(/\r?\n/);
      const matched = lines.some((line) => {
        const clean = line.trim().replace(/^\/+/, "").replace(/\/+$/, "");
        if (!clean || clean.startsWith("#")) {
          return false;
        }
        return (
          clean === normalizedExpected ||
          clean === relTarget ||
          clean === `**/${normalizedExpected}`
        );
      });
      if (matched) {
        return { matchedFile: gitignorePath, status: "ignored" };
      }
    }

    if (existsSync(path.join(current, ".git"))) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return { status: sawAnyGitignore ? "unignored" : "missing" };
}

function validateMapperAndCompiler(
  resolved: ResolvedTsconfig,
  cwd: string,
  checks: DoctorCheck[],
): { configuredCacheDir?: string } {
  const relPath = path.relative(cwd, resolved.tsconfigPath) || "tsconfig.json";
  let configuredCacheDir: string | undefined;

  const entry = extractApicalMapperEntry(
    resolved.contentMappers,
    resolved.contentMappersSourcePath ?? resolved.tsconfigPath,
  );
  if (!entry) {
    checks.push({
      id: "contentMappers",
      message: `${relPath} does not configure ${CONTENT_MAPPER_PACKAGE_NAME} in contentMappers.`,
      status: "fail",
      suggestion: `Run "npx ${CONTENT_MAPPER_PACKAGE_NAME} init" or extend "${CONTENT_MAPPER_PACKAGE_NAME}/tsconfig".`,
    });
  } else {
    const extensions = entry.extensions;
    if (
      !Array.isArray(extensions) ||
      extensions.length === 0 ||
      extensions.some((ext) => typeof ext !== "string" || !ext.startsWith("."))
    ) {
      checks.push({
        id: "contentMappers.extensions",
        message: `${relPath} has invalid contentMappers[].extensions (expected non-empty array of ".ext" strings).`,
        status: "fail",
        suggestion: 'Set "extensions": [".yaml", ".yml"].',
      });
    } else if (extensions.some((ext) => ext.toLowerCase().endsWith(".json"))) {
      checks.push({
        id: "contentMappers.extensions",
        message: `${relPath} registers a .json extension in contentMappers, which TypeScript 7.1 rejects with TS18066.`,
        status: "fail",
        suggestion:
          "Use .yaml/.yml in contentMappers and symlink .json specs to .yaml (e.g. ln -s petstore.json petstore.yaml).",
      });
    } else {
      checks.push({
        id: "contentMappers",
        message: `${relPath} configures ${CONTENT_MAPPER_PACKAGE_NAME} (${extensions.join(", ")}).`,
        status: "pass",
      });
    }

    if (entry.options !== undefined) {
      if (!isRecord(entry.options)) {
        checks.push({
          id: "contentMappers.options",
          message: `${relPath} contentMappers[].options must be an object.`,
          status: "fail",
        });
      } else {
        const unknownKeys = Object.keys(entry.options).filter(
          (key) => !KNOWN_MAPPER_OPTION_KEYS.has(key),
        );
        if (unknownKeys.length > 0) {
          checks.push({
            id: "contentMappers.options",
            message: `${relPath} has unknown contentMappers[].options key(s): ${unknownKeys.join(", ")}.`,
            status: "fail",
            suggestion: `Supported keys: ${[...KNOWN_MAPPER_OPTION_KEYS].join(", ")}.`,
          });
        } else {
          const configDir = path.dirname(resolved.tsconfigPath);
          const rawBaseDir = entry.options["baseDir"];
          let baseDirError: string | undefined;
          let effectiveBaseDir = configDir;
          if (rawBaseDir !== undefined) {
            if (typeof rawBaseDir !== "string" || !rawBaseDir.trim()) {
              baseDirError = "baseDir must be a non-empty string.";
            } else {
              effectiveBaseDir = path.resolve(configDir, rawBaseDir.trim());
            }
          }

          const rawCacheDir = entry.options["cacheDir"];
          let cacheDirError: string | undefined;
          if (rawCacheDir !== undefined) {
            if (typeof rawCacheDir !== "string" || !rawCacheDir.trim()) {
              cacheDirError = "cacheDir must be a non-empty string.";
            } else {
              configuredCacheDir = path.resolve(
                effectiveBaseDir,
                rawCacheDir.trim(),
              );
            }
          }

          if (baseDirError || cacheDirError) {
            checks.push({
              id: "contentMappers.options",
              message: `${relPath} has invalid option: ${baseDirError ?? cacheDirError}`,
              status: "fail",
            });
          } else {
            try {
              const normalized = normalizeGeneratorOptions(
                {
                  ...(entry.options["extraProps"] !== undefined
                    ? {
                        extraProps: entry.options[
                          "extraProps"
                        ] as GeneratorOptions["extraProps"],
                      }
                    : {}),
                  ...(entry.options["formatOverrides"] !== undefined
                    ? {
                        formatOverrides: entry.options[
                          "formatOverrides"
                        ] as GeneratorOptions["formatOverrides"],
                      }
                    : {}),
                  ...(entry.options["includeRoutes"] !== undefined
                    ? {
                        includeRoutes: entry.options[
                          "includeRoutes"
                        ] as GeneratorOptions["includeRoutes"],
                      }
                    : {}),
                  ...(entry.options["includeServer"] !== undefined
                    ? {
                        includeServer: entry.options[
                          "includeServer"
                        ] as GeneratorOptions["includeServer"],
                      }
                    : {}),
                },
                effectiveBaseDir,
              );

              const missingOverrides = normalized.formatOverrides.filter(
                (override) =>
                  override.import.kind === "path" &&
                  !existsSync(override.import.path),
              );
              if (missingOverrides.length > 0) {
                checks.push({
                  id: "contentMappers.options",
                  message: `${relPath} formatOverrides references missing file(s): ${missingOverrides.map((o) => (o.import.kind === "path" ? o.import.path : "")).join(", ")}.`,
                  status: "warn",
                });
              } else {
                checks.push({
                  id: "contentMappers.options",
                  message: `${relPath} contentMappers[].options are valid.`,
                  status: "pass",
                });
              }
            } catch (error) {
              checks.push({
                id: "contentMappers.options",
                message: `${relPath} has invalid contentMappers[].options: ${error instanceof Error ? error.message : String(error)}`,
                status: "fail",
              });
            }
          }
        }
      }
    }
  }

  const co = resolved.compilerOptions;
  if (co["allowImportingTsExtensions"] === true) {
    checks.push({
      id: "compilerOptions.allowImportingTsExtensions",
      message: `${relPath} enables compilerOptions.allowImportingTsExtensions.`,
      status: "pass",
    });
  } else {
    checks.push({
      id: "compilerOptions.allowImportingTsExtensions",
      message: `${relPath} is missing compilerOptions.allowImportingTsExtensions: true.`,
      status: "fail",
      suggestion:
        'Generated cache files import each other with explicit .ts extensions; set "allowImportingTsExtensions": true.',
    });
  }

  const emitCompatible =
    co["noEmit"] === true ||
    co["emitDeclarationOnly"] === true ||
    co["rewriteRelativeImportExtensions"] === true;
  if (emitCompatible) {
    checks.push({
      id: "compilerOptions.emitMode",
      message: `${relPath} sets a compatible emit mode for .ts extension imports.`,
      status: "pass",
    });
  } else {
    checks.push({
      id: "compilerOptions.emitMode",
      message: `${relPath} must enable noEmit, emitDeclarationOnly, or rewriteRelativeImportExtensions when allowImportingTsExtensions is true.`,
      status: "fail",
      suggestion: 'Set "noEmit": true in compilerOptions.',
    });
  }

  const moduleResolution = co["moduleResolution"];
  if (
    typeof moduleResolution === "string" &&
    LEGACY_MODULE_RESOLUTION.has(moduleResolution.toLowerCase())
  ) {
    checks.push({
      id: "compilerOptions.moduleResolution",
      message: `${relPath} uses legacy moduleResolution "${moduleResolution}".`,
      status: "warn",
      suggestion: 'Prefer "nodenext" or "bundler" for modern package exports.',
    });
  }

  return { configuredCacheDir };
}

/**
 * Validates that a project's Node.js version, dependencies, `tsconfig.json`,
 * `.gitignore`, and scripts are properly configured for
 * `@apical-ts/content-mapper`.
 */
export function runDoctor(options: DoctorOptions = {}): DoctorReport {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const checks: DoctorCheck[] = [];
  const nodeVersion = options.nodeVersion ?? process.versions.node;

  if (isNodeVersionSupported(nodeVersion)) {
    checks.push({
      id: "node",
      message: `Node.js ${nodeVersion} satisfies >=24.0.0.`,
      status: "pass",
    });
  } else {
    checks.push({
      id: "node",
      message: `Node.js ${nodeVersion} is older than required >=24.0.0.`,
      status: "fail",
      suggestion: "Upgrade Node.js to 24 or newer.",
    });
  }

  const detection = detectProject(cwd, {
    nodeVersion,
    ...(options.tsconfig !== undefined ? { tsconfig: options.tsconfig } : {}),
  });
  const pkg = readPackageJson(cwd);

  const tsInstalled = findInstalledPackageVersion(cwd, "typescript");
  const tsDep = detection.dependencies.find((d) => d.name === "typescript");
  const tsVersion = tsInstalled ?? tsDep?.specifier;
  if (tsVersion && isTypeScriptVersionSupported(tsVersion)) {
    checks.push({
      id: "dep.typescript",
      message: `TypeScript ${tsVersion} satisfies >=7.1.1-rc.`,
      status: "pass",
    });
  } else {
    checks.push({
      id: "dep.typescript",
      message: tsVersion
        ? `TypeScript ${tsVersion} does not support contentMappers (requires >=7.1.1-rc).`
        : "TypeScript >=7.1.1-rc was not found in node_modules or package.json.",
      status: "fail",
      suggestion: `Install TypeScript 7.1+: ${detection.packageManager === "npm" ? "npm install -D" : `${detection.packageManager} add -D`} typescript@rc`,
    });
  }

  const zodInstalled = findInstalledPackageVersion(cwd, "zod");
  const zodDep = detection.dependencies.find((d) => d.name === "zod");
  const zodVersion = zodInstalled ?? zodDep?.specifier;
  if (zodVersion && isZodVersionSupported(zodVersion)) {
    checks.push({
      id: "dep.zod",
      message: `zod ${zodVersion} satisfies ^4.0.0.`,
      status: "pass",
    });
  } else {
    checks.push({
      id: "dep.zod",
      message: zodVersion
        ? `zod ${zodVersion} is incompatible (requires zod v4).`
        : "zod v4 was not found in node_modules or package.json.",
      status: "fail",
      suggestion: `Install zod v4: ${detection.packageManager === "npm" ? "npm install" : `${detection.packageManager} add`} zod@^4`,
    });
  }

  const stdInstalled = findInstalledPackageVersion(
    cwd,
    "@standard-schema/spec",
  );
  const stdDep = detection.dependencies.find(
    (d) => d.name === "@standard-schema/spec",
  );
  const stdVersion = stdInstalled ?? stdDep?.specifier;
  if (stdVersion) {
    checks.push({
      id: "dep.standard-schema",
      message: `@standard-schema/spec ${stdVersion} is available.`,
      status: "pass",
    });
  } else {
    checks.push({
      id: "dep.standard-schema",
      message:
        "@standard-schema/spec was not found in node_modules or package.json.",
      status: "fail",
      suggestion: `Install @standard-schema/spec: ${detection.packageManager === "npm" ? "npm install" : `${detection.packageManager} add`} @standard-schema/spec`,
    });
  }

  const targetTsconfigPath = options.tsconfig
    ? path.resolve(cwd, options.tsconfig)
    : path.join(cwd, "tsconfig.json");
  let configuredCacheDir: string | undefined;

  if (!existsSync(targetTsconfigPath)) {
    checks.push({
      id: "tsconfig",
      message: `Missing ${path.relative(cwd, targetTsconfigPath) || "tsconfig.json"}.`,
      status: "fail",
      suggestion: `Run "npx ${CONTENT_MAPPER_PACKAGE_NAME} init".`,
    });
  } else {
    let resolved: ResolvedTsconfig | undefined;
    try {
      resolved = resolveTsconfigChain(targetTsconfigPath);
      checks.push({
        id: "tsconfig",
        message: `Parsed ${path.relative(cwd, targetTsconfigPath) || "tsconfig.json"}.`,
        status: "pass",
      });
    } catch (error) {
      checks.push({
        id: "tsconfig",
        message: `Failed to parse ${path.relative(cwd, targetTsconfigPath) || "tsconfig.json"}: ${error instanceof Error ? error.message : String(error)}`,
        status: "fail",
      });
    }

    if (resolved) {
      const hasDirectEntry = Boolean(
        extractApicalMapperEntry(
          resolved.contentMappers,
          resolved.contentMappersSourcePath ?? resolved.tsconfigPath,
        ),
      );
      const isSolutionRoot =
        !hasDirectEntry &&
        Array.isArray(resolved.files) &&
        resolved.files.length === 0 &&
        Array.isArray(resolved.references) &&
        resolved.references.length > 0;

      if (isSolutionRoot) {
        const refPaths = resolveTsconfigReferences(resolved);
        const configuredRefs: ResolvedTsconfig[] = [];
        for (const refPath of refPaths) {
          try {
            const refResolved = resolveTsconfigChain(refPath);
            if (
              extractApicalMapperEntry(
                refResolved.contentMappers,
                refResolved.contentMappersSourcePath ??
                  refResolved.tsconfigPath,
              )
            ) {
              configuredRefs.push(refResolved);
            }
          } catch {
            // Skip unreadable reference.
          }
        }

        if (configuredRefs.length === 0) {
          checks.push({
            id: "tsconfig.solution",
            message:
              "tsconfig.json is a solution-style root (files: []) and none of its referenced tsconfigs configure @apical-ts/content-mapper.",
            status: "fail",
            suggestion: `Run "npx ${CONTENT_MAPPER_PACKAGE_NAME} init" to configure the referenced project tsconfig.`,
          });
        } else {
          checks.push({
            id: "tsconfig.solution",
            message: `Solution-style tsconfig references configured project(s): ${configuredRefs.map((r) => path.relative(cwd, r.tsconfigPath)).join(", ")}.`,
            status: "pass",
          });
          for (const refConfig of configuredRefs) {
            const result = validateMapperAndCompiler(refConfig, cwd, checks);
            configuredCacheDir ??= result.configuredCacheDir;
          }
        }
      } else {
        const result = validateMapperAndCompiler(resolved, cwd, checks);
        configuredCacheDir = result.configuredCacheDir;
      }
    }
  }

  let expectedGitignoreEntry = ".apical";
  if (configuredCacheDir) {
    const relCache = path.relative(cwd, configuredCacheDir);
    if (
      relCache &&
      relCache !== ".." &&
      !relCache.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relCache)
    ) {
      expectedGitignoreEntry = relCache.split(path.sep).join("/");
    }
  }

  const gitignoreResult = isGitignoreIgnored(cwd, expectedGitignoreEntry);
  if (gitignoreResult.status === "ignored") {
    const relGitignore =
      path.relative(
        cwd,
        gitignoreResult.matchedFile ?? path.join(cwd, ".gitignore"),
      ) || ".gitignore";
    checks.push({
      id: "gitignore",
      message: `${relGitignore} ignores ${expectedGitignoreEntry}.`,
      status: "pass",
    });
  } else if (gitignoreResult.status === "missing") {
    checks.push({
      id: "gitignore",
      message: `.gitignore not found (cache directory "${expectedGitignoreEntry}" may be tracked by git).`,
      status: "warn",
      suggestion: `Add "${expectedGitignoreEntry}" to .gitignore.`,
    });
  } else {
    checks.push({
      id: "gitignore",
      message: `.gitignore does not ignore "${expectedGitignoreEntry}".`,
      status: "warn",
      suggestion: `Add "${expectedGitignoreEntry}" to .gitignore.`,
    });
  }

  const scripts = pkg && isRecord(pkg["scripts"]) ? pkg["scripts"] : undefined;
  if (scripts) {
    const tscScripts = Object.entries(scripts).filter(
      ([, cmd]) =>
        typeof cmd === "string" &&
        /\btsc\b/.test(cmd) &&
        !cmd.includes("--runExternalCode"),
    );
    if (tscScripts.length > 0) {
      checks.push({
        id: "scripts.tsc",
        message: `package.json script(s) run tsc without --runExternalCode: ${tscScripts.map(([name]) => name).join(", ")}.`,
        status: "warn",
        suggestion:
          "Pass --runExternalCode to tsc scripts so TypeScript runs external content mappers.",
      });
    } else {
      checks.push({
        id: "scripts.tsc",
        message:
          "package.json tsc scripts include --runExternalCode (or none defined).",
        status: "pass",
      });
    }
  }

  const summary = {
    fail: checks.filter((c) => c.status === "fail").length,
    pass: checks.filter((c) => c.status === "pass").length,
    warn: checks.filter((c) => c.status === "warn").length,
  };

  return {
    checks,
    cwd,
    ok: summary.fail === 0,
    summary,
  };
}

/** Formats a `DoctorReport` for terminal output. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = ["@apical-ts/content-mapper doctor:"];

  for (const check of report.checks) {
    const icon =
      check.status === "pass"
        ? "PASS"
        : check.status === "warn"
          ? "WARN"
          : "FAIL";
    lines.push(`  [${icon}] ${check.message}`);
    if (check.suggestion && check.status !== "pass") {
      lines.push(`         -> ${check.suggestion}`);
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warning(s), ${report.summary.fail} failed.`,
  );

  return lines.join("\n");
}
