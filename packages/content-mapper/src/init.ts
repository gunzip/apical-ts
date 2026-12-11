import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { detectIndent, parseJsonc, setJsoncProperty } from "./jsonc.js";
import { normalizeGeneratorOptions, type ExtraPropsMode } from "./options.js";
import {
  CONTENT_MAPPER_PACKAGE_NAME,
  extractApicalMapperEntry,
  isApicalMapperPackage,
  resolveTsconfigChain,
  resolveTsconfigReferences,
  type ResolvedTsconfig,
} from "./tsconfig.js";

type PackageManager = "pnpm" | "yarn" | "bun" | "npm";
type DetectedTool = "vite" | "vitest" | "tsup" | "esbuild" | "rollup" | "node";

interface DependencyCheck {
  installedVersion?: string;
  name: string;
  required: string;
  specifier?: string;
  status: "ok" | "missing" | "outdated";
}

export interface ProjectDetection {
  bundlers: DetectedTool[];
  cwd: string;
  dependencies: DependencyCheck[];
  hasPackageJson: boolean;
  nodeVersion: string;
  nodeVersionOk: boolean;
  packageManager: PackageManager;
  solutionStyleNote?: string;
  targetTsconfigPath: string;
}

export interface InitOptions {
  cacheDir?: string;
  cwd?: string;
  dryRun?: boolean;
  extraProps?: ExtraPropsMode;
  gitignore?: boolean;
  includeRoutes?: boolean;
  includeServer?: boolean;
  nodeVersion?: string;
  scripts?: boolean;
  tsconfig?: string;
  useExtends?: boolean;
}

interface InitFileAction {
  action: "create" | "update" | "unchanged";
  description: string;
  file: string;
}

export interface InitResult {
  actions: InitFileAction[];
  detected: ProjectDetection;
  dryRun: boolean;
  installCommands: string[];
  nextSteps: string[];
  warnings: string[];
}

export const PRESET_EXTENDS_SPECIFIER = `${CONTENT_MAPPER_PACKAGE_NAME}/tsconfig`;
const PRESET_EXTENDS_ALIASES = new Set([
  PRESET_EXTENDS_SPECIFIER,
  `${CONTENT_MAPPER_PACKAGE_NAME}/tsconfig.json`,
]);

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

/**
 * Parses a concrete version or common semver range (`^7.1.1-rc`, `>=4.0.0`,
 * `4.x`) into numeric components for minimum-version validation.
 */
function parseMinimumSemver(raw: string | undefined): ParsedSemver | undefined {
  if (!raw) {
    return undefined;
  }
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(
    raw.trim(),
  );
  if (!match) {
    return undefined;
  }
  return {
    major: Number(match[1]),
    minor: match[2] !== undefined ? Number(match[2]) : 0,
    patch: match[3] !== undefined ? Number(match[3]) : 0,
    ...(match[4] !== undefined ? { prerelease: match[4] } : {}),
  };
}

export function isNodeVersionSupported(version: string): boolean {
  const parsed = parseMinimumSemver(version);
  return parsed !== undefined && parsed.major >= 24;
}

export function isTypeScriptVersionSupported(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "rc" || trimmed === "next") {
    return true;
  }
  const parsed = parseMinimumSemver(raw);
  if (!parsed) {
    return false;
  }
  if (parsed.major > 7) {
    return true;
  }
  if (parsed.major < 7) {
    return false;
  }
  if (parsed.minor > 1) {
    return true;
  }
  if (parsed.minor < 1) {
    return false;
  }
  if (parsed.patch > 1) {
    return true;
  }
  if (parsed.patch < 1) {
    return false;
  }
  // 7.1.1-rc or 7.1.1+ are supported; earlier prereleases like 7.1.1-alpha are not.
  if (!parsed.prerelease) {
    return true;
  }
  return parsed.prerelease >= "rc";
}

export function isZodVersionSupported(raw: string | undefined): boolean {
  const parsed = parseMinimumSemver(raw);
  return parsed !== undefined && parsed.major >= 4;
}

function readPackageJsonObject(
  filePath: string,
): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function findInstalledPackageVersion(
  startDir: string,
  packageName: string,
): string | undefined {
  let current = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(
      current,
      "node_modules",
      ...packageName.split("/"),
      "package.json",
    );
    const manifest = readPackageJsonObject(candidate);
    if (manifest && typeof manifest["version"] === "string") {
      return manifest["version"];
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function findDeclaredDependency(
  pkg: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  if (!pkg) {
    return undefined;
  }
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    const section = pkg[field];
    if (
      typeof section === "object" &&
      section !== null &&
      !Array.isArray(section) &&
      typeof (section as Record<string, unknown>)[name] === "string"
    ) {
      return (section as Record<string, string>)[name];
    }
  }
  return undefined;
}

function detectPackageManager(cwd: string): PackageManager {
  let current = path.resolve(cwd);
  for (;;) {
    if (existsSync(path.join(current, "pnpm-lock.yaml"))) {
      return "pnpm";
    }
    if (existsSync(path.join(current, "yarn.lock"))) {
      return "yarn";
    }
    if (
      existsSync(path.join(current, "bun.lock")) ||
      existsSync(path.join(current, "bun.lockb"))
    ) {
      return "bun";
    }
    if (existsSync(path.join(current, "package-lock.json"))) {
      return "npm";
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return "npm";
    }
    current = parent;
  }
}

function hasAnyConfigFile(cwd: string, prefixes: string[]): boolean {
  const extensions = ["js", "mjs", "cjs", "ts", "mts", "cts"];
  for (const prefix of prefixes) {
    for (const ext of extensions) {
      if (existsSync(path.join(cwd, `${prefix}.${ext}`))) {
        return true;
      }
    }
  }
  return false;
}

function detectBundlers(
  cwd: string,
  pkg: Record<string, unknown> | undefined,
): DetectedTool[] {
  const detected: DetectedTool[] = [];
  const hasDep = (name: string) =>
    findDeclaredDependency(pkg, name) !== undefined;

  if (hasDep("vite") || hasAnyConfigFile(cwd, ["vite.config"])) {
    detected.push("vite");
  }
  if (hasDep("vitest") || hasAnyConfigFile(cwd, ["vitest.config"])) {
    detected.push("vitest");
  }
  if (hasDep("tsup") || hasAnyConfigFile(cwd, ["tsup.config"])) {
    detected.push("tsup");
  }
  if (hasDep("esbuild")) {
    detected.push("esbuild");
  }
  if (hasDep("rollup") || hasAnyConfigFile(cwd, ["rollup.config"])) {
    detected.push("rollup");
  }

  return detected.length > 0 ? detected : ["node"];
}

function auditDependencies(
  cwd: string,
  pkg: Record<string, unknown> | undefined,
): DependencyCheck[] {
  const checks: Array<{
    name: string;
    required: string;
    validate: (version: string | undefined) => boolean;
  }> = [
    {
      name: CONTENT_MAPPER_PACKAGE_NAME,
      required: "installed",
      validate: (v) => Boolean(v),
    },
    {
      name: "typescript",
      required: ">=7.1.1-rc",
      validate: isTypeScriptVersionSupported,
    },
    {
      name: "zod",
      required: "^4.0.0",
      validate: isZodVersionSupported,
    },
    {
      name: "@standard-schema/spec",
      required: "^1.0.0",
      validate: (v) => Boolean(v),
    },
  ];

  return checks.map(({ name, required, validate }) => {
    const installedVersion = findInstalledPackageVersion(cwd, name);
    const specifier = findDeclaredDependency(pkg, name);
    const versionToCheck = installedVersion ?? specifier;

    let status: DependencyCheck["status"] = "missing";
    if (versionToCheck) {
      status = validate(versionToCheck) ? "ok" : "outdated";
    }

    return {
      ...(installedVersion !== undefined ? { installedVersion } : {}),
      name,
      required,
      ...(specifier !== undefined ? { specifier } : {}),
      status,
    };
  });
}

function pickSolutionStyleTarget(
  cwd: string,
  rootTsconfigPath: string,
): { note?: string; targetPath: string } {
  if (!existsSync(rootTsconfigPath)) {
    return { targetPath: rootTsconfigPath };
  }
  let resolved: ResolvedTsconfig;
  try {
    resolved = resolveTsconfigChain(rootTsconfigPath);
  } catch {
    return { targetPath: rootTsconfigPath };
  }

  const isSolutionStyle =
    Array.isArray(resolved.files) &&
    resolved.files.length === 0 &&
    Array.isArray(resolved.references) &&
    resolved.references.length > 0;
  if (!isSolutionStyle) {
    return { targetPath: rootTsconfigPath };
  }

  const refPaths = resolveTsconfigReferences(resolved);
  if (refPaths.length === 0) {
    return { targetPath: rootTsconfigPath };
  }

  const preferred =
    refPaths.find(
      (candidate) => path.basename(candidate) === "tsconfig.app.json",
    ) ??
    refPaths.find((candidate) => {
      const base = path.basename(candidate).toLowerCase();
      return !base.includes("node") && !base.includes("vitest");
    }) ??
    refPaths[0]!;

  return {
    note: `Detected solution-style tsconfig.json (files: []); targeting ${path.relative(cwd, preferred) || preferred} so TypeScript inherits contentMappers.`,
    targetPath: preferred,
  };
}

/**
 * Inspects a project directory to identify its package manager, bundlers,
 * target `tsconfig.json` (including solution-style references), and dependency
 * status.
 */
export function detectProject(
  cwd: string = process.cwd(),
  options: { nodeVersion?: string; tsconfig?: string } = {},
): ProjectDetection {
  const resolvedCwd = path.resolve(cwd);
  const pkgPath = path.join(resolvedCwd, "package.json");
  const pkg = readPackageJsonObject(pkgPath);
  const packageManager = detectPackageManager(resolvedCwd);
  const bundlers = detectBundlers(resolvedCwd, pkg);
  const dependencies = auditDependencies(resolvedCwd, pkg);

  let targetTsconfigPath = options.tsconfig
    ? path.resolve(resolvedCwd, options.tsconfig)
    : path.join(resolvedCwd, "tsconfig.json");
  let solutionStyleNote: string | undefined;

  if (!options.tsconfig) {
    const picked = pickSolutionStyleTarget(resolvedCwd, targetTsconfigPath);
    targetTsconfigPath = picked.targetPath;
    solutionStyleNote = picked.note;
  }

  const nodeVersion = options.nodeVersion ?? process.versions.node;

  return {
    bundlers,
    cwd: resolvedCwd,
    dependencies,
    hasPackageJson: pkg !== undefined,
    nodeVersion,
    nodeVersionOk: isNodeVersionSupported(nodeVersion),
    packageManager,
    ...(solutionStyleNote !== undefined ? { solutionStyleNote } : {}),
    targetTsconfigPath,
  };
}

function buildInstallCommands(
  pm: PackageManager,
  dependencies: DependencyCheck[],
): string[] {
  const runtimePackages: string[] = [];
  const devPackages: string[] = [];

  for (const dep of dependencies) {
    if (dep.status === "ok") {
      continue;
    }
    if (dep.name === "typescript") {
      devPackages.push("typescript@rc");
    } else if (dep.name === "zod") {
      runtimePackages.push("zod@^4");
    } else {
      runtimePackages.push(dep.name);
    }
  }

  const commands: string[] = [];
  const addCmd = pm === "npm" ? "npm install" : `${pm} add`;
  const devFlag = pm === "npm" ? "-D" : "-D";

  if (runtimePackages.length > 0) {
    commands.push(`${addCmd} ${runtimePackages.join(" ")}`);
  }
  if (devPackages.length > 0) {
    commands.push(`${addCmd} ${devFlag} ${devPackages.join(" ")}`);
  }
  return commands;
}

function buildNextSteps(
  detection: ProjectDetection,
  hasTypecheckScript: boolean,
): string[] {
  const steps: string[] = [];

  if (!detection.nodeVersionOk) {
    steps.push(
      `Upgrade Node.js to >=24.0.0 (current: ${detection.nodeVersion}).`,
    );
  }

  if (hasTypecheckScript) {
    const runPrefix =
      detection.packageManager === "npm"
        ? "npm run"
        : `${detection.packageManager} run`;
    steps.push(`Run type checking with: ${runPrefix} typecheck`);
  } else {
    steps.push("Run type checking with: tsc --noEmit --runExternalCode");
  }

  if (detection.bundlers.includes("vite")) {
    steps.push(
      'In vite.config.ts: import { apicalOasRollup } from "@apical-ts/content-mapper/plugin"; // plugins: [apicalOasRollup()]',
    );
  }
  if (detection.bundlers.includes("vitest")) {
    steps.push(
      'In vitest.config.ts: import { apicalOasRollup } from "@apical-ts/content-mapper/plugin"; // plugins: [apicalOasRollup()]',
    );
  }
  if (detection.bundlers.includes("tsup")) {
    steps.push(
      'In tsup.config.ts: import { apicalOas } from "@apical-ts/content-mapper/plugin"; // esbuildPlugins: [apicalOas()]',
    );
  } else if (detection.bundlers.includes("esbuild")) {
    steps.push(
      'In esbuild build: import { apicalOas } from "@apical-ts/content-mapper/plugin"; // plugins: [apicalOas()]',
    );
  }
  if (detection.bundlers.includes("rollup")) {
    steps.push(
      "In rollup.config.js: use apicalOasRollup() together with a TS transform covering **/*.yaml and **/.apical/**/*.ts",
    );
  }
  if (detection.bundlers.includes("node")) {
    steps.push(
      "Run directly with Node: node --import @apical-ts/content-mapper/register ./src/app.ts",
    );
  }

  return steps;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildMapperOptionsPatch(
  options: InitOptions,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (options.extraProps !== undefined) {
    result["extraProps"] = options.extraProps;
  }
  if (options.includeRoutes !== undefined) {
    result["includeRoutes"] = options.includeRoutes;
  }
  if (options.includeServer !== undefined) {
    result["includeServer"] = options.includeServer;
  }
  if (options.cacheDir !== undefined) {
    result["cacheDir"] = options.cacheDir;
  }
  return result;
}

function stripEmptyOptions<T extends Record<string, unknown>>(obj: T): T {
  const copy = { ...obj };
  if ("options" in copy && isRecord(copy["options"])) {
    if (Object.keys(copy["options"]).length === 0) {
      delete copy["options"];
    }
  }
  return copy;
}

function includesPresetAlias(rawExtends: unknown): boolean {
  if (typeof rawExtends === "string") {
    return PRESET_EXTENDS_ALIASES.has(rawExtends.trim());
  }
  if (Array.isArray(rawExtends)) {
    return rawExtends.some(
      (item) =>
        typeof item === "string" && PRESET_EXTENDS_ALIASES.has(item.trim()),
    );
  }
  return false;
}

function hasCustomMapperOptions(options: InitOptions): boolean {
  return (
    (options.extraProps !== undefined && options.extraProps !== "strip") ||
    options.includeRoutes === true ||
    options.includeServer === true ||
    options.cacheDir !== undefined
  );
}

function isBundlerEnvironment(bundlers: DetectedTool[]): boolean {
  return bundlers.some((tool) => tool !== "node");
}

async function patchTsconfig(
  detection: ProjectDetection,
  options: InitOptions,
  warnings: string[],
): Promise<InitFileAction> {
  const targetPath = detection.targetTsconfigPath;
  const relativeTarget =
    path.relative(detection.cwd, targetPath) || "tsconfig.json";
  const customRequested = hasCustomMapperOptions(options);
  const preferBundlerModule = isBundlerEnvironment(detection.bundlers);

  if (!existsSync(targetPath)) {
    const compilerBase = preferBundlerModule
      ? { module: "esnext", moduleResolution: "bundler" }
      : { module: "nodenext", moduleResolution: "nodenext" };

    const usePreset = options.useExtends !== false && !customRequested;
    const mapperOptions = buildMapperOptionsPatch(options);
    const content = usePreset
      ? {
          extends: PRESET_EXTENDS_SPECIFIER,
          compilerOptions: compilerBase,
        }
      : {
          compilerOptions: {
            ...compilerBase,
            allowImportingTsExtensions: true,
            noEmit: true,
          },
          contentMappers: [
            {
              package: CONTENT_MAPPER_PACKAGE_NAME,
              extensions: [".yaml", ".yml"],
              ...(Object.keys(mapperOptions).length > 0
                ? { options: mapperOptions }
                : {}),
            },
          ],
        };

    if (!options.dryRun) {
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(
        targetPath,
        `${JSON.stringify(content, null, 2)}\n`,
        "utf8",
      );
    }

    return {
      action: "create",
      description: usePreset
        ? `Create ${relativeTarget} extending ${PRESET_EXTENDS_SPECIFIER}`
        : `Create ${relativeTarget} with @apical-ts/content-mapper configuration`,
      file: targetPath,
    };
  }

  const originalText = await readFile(targetPath, "utf8");
  const rawParsed = parseJsonc(originalText);
  if (!isRecord(rawParsed)) {
    throw new Error(
      `Expected ${relativeTarget} to contain a JSON object at top level.`,
    );
  }

  let resolved: ResolvedTsconfig | undefined;
  try {
    resolved = resolveTsconfigChain(targetPath);
  } catch {
    resolved = undefined;
  }

  const rawContentMappers = rawParsed["contentMappers"];
  const hasOwnContentMappers = Array.isArray(rawContentMappers);
  const inheritedMappers = resolved?.contentMappers;
  const inheritedApicalEntry = extractApicalMapperEntry(
    inheritedMappers,
    resolved?.contentMappersSourcePath ?? targetPath,
  );
  const hasNonApicalInheritedMappers =
    !hasOwnContentMappers &&
    Array.isArray(inheritedMappers) &&
    inheritedMappers.length > 0 &&
    !inheritedApicalEntry;

  const canUsePreset =
    options.useExtends !== false &&
    !customRequested &&
    !hasOwnContentMappers &&
    !hasNonApicalInheritedMappers;

  let nextText = originalText;
  const rawCompilerOptions = isRecord(rawParsed["compilerOptions"])
    ? rawParsed["compilerOptions"]
    : undefined;
  const resolvedCompilerOptions =
    resolved?.compilerOptions ?? rawCompilerOptions ?? {};

  if (canUsePreset) {
    const rawExtends = rawParsed["extends"];
    if (!includesPresetAlias(rawExtends)) {
      const nextExtends =
        rawExtends === undefined
          ? PRESET_EXTENDS_SPECIFIER
          : typeof rawExtends === "string"
            ? [rawExtends, PRESET_EXTENDS_SPECIFIER]
            : Array.isArray(rawExtends)
              ? [...rawExtends, PRESET_EXTENDS_SPECIFIER]
              : PRESET_EXTENDS_SPECIFIER;
      nextText = setJsoncProperty(nextText, ["extends"], nextExtends);
    }

    if (rawCompilerOptions?.["allowImportingTsExtensions"] === false) {
      nextText = setJsoncProperty(
        nextText,
        ["compilerOptions", "allowImportingTsExtensions"],
        true,
      );
    }

    if (
      rawCompilerOptions?.["noEmit"] === false &&
      resolvedCompilerOptions["emitDeclarationOnly"] !== true &&
      resolvedCompilerOptions["rewriteRelativeImportExtensions"] !== true
    ) {
      warnings.push(
        `${relativeTarget} explicitly sets compilerOptions.noEmit to false; TypeScript requires noEmit, emitDeclarationOnly, or rewriteRelativeImportExtensions when allowImportingTsExtensions is enabled.`,
      );
    }
  } else {
    if (resolvedCompilerOptions["allowImportingTsExtensions"] !== true) {
      nextText = setJsoncProperty(
        nextText,
        ["compilerOptions", "allowImportingTsExtensions"],
        true,
      );
    }

    const emitCompatible =
      resolvedCompilerOptions["noEmit"] === true ||
      resolvedCompilerOptions["emitDeclarationOnly"] === true ||
      resolvedCompilerOptions["rewriteRelativeImportExtensions"] === true;
    if (!emitCompatible) {
      if (rawCompilerOptions?.["noEmit"] === false) {
        warnings.push(
          `${relativeTarget} explicitly sets compilerOptions.noEmit to false; TypeScript requires noEmit, emitDeclarationOnly, or rewriteRelativeImportExtensions when allowImportingTsExtensions is enabled.`,
        );
      } else {
        nextText = setJsoncProperty(
          nextText,
          ["compilerOptions", "noEmit"],
          true,
        );
      }
    }

    const mapperPatchOptions = buildMapperOptionsPatch(options);
    const sourceList: unknown[] = Array.isArray(rawContentMappers)
      ? rawContentMappers
      : Array.isArray(inheritedMappers)
        ? inheritedMappers.filter(
            (entry) =>
              !(
                isRecord(entry) &&
                isApicalMapperPackage(
                  entry["package"],
                  resolved?.contentMappersSourcePath ?? targetPath,
                )
              ),
          )
        : [];

    const nextMappers: Record<string, unknown>[] = [];
    let updatedExisting = false;

    for (const entry of sourceList) {
      if (!isRecord(entry)) {
        continue;
      }
      if (isApicalMapperPackage(entry["package"], targetPath)) {
        updatedExisting = true;
        const existingExtensions = Array.isArray(entry["extensions"])
          ? entry["extensions"].filter(
              (ext): ext is string => typeof ext === "string",
            )
          : [];
        const extensions =
          existingExtensions.length > 0
            ? existingExtensions
            : [".yaml", ".yml"];
        const mergedOptions = isRecord(entry["options"])
          ? { ...entry["options"], ...mapperPatchOptions }
          : mapperPatchOptions;
        const updatedEntry = stripEmptyOptions({
          ...entry,
          extensions,
          ...(Object.keys(mergedOptions).length > 0
            ? { options: mergedOptions }
            : {}),
          package: CONTENT_MAPPER_PACKAGE_NAME,
        });
        nextMappers.push(updatedEntry);
      } else {
        nextMappers.push(entry);
      }
    }

    if (!updatedExisting) {
      const createdEntry = stripEmptyOptions({
        package: CONTENT_MAPPER_PACKAGE_NAME,
        extensions: [".yaml", ".yml"],
        ...(Object.keys(mapperPatchOptions).length > 0
          ? { options: mapperPatchOptions }
          : {}),
      });
      nextMappers.push(createdEntry);
    }

    const currentSerialized = JSON.stringify(rawContentMappers);
    const nextSerialized = JSON.stringify(nextMappers);
    if (currentSerialized !== nextSerialized) {
      nextText = setJsoncProperty(nextText, ["contentMappers"], nextMappers);
    }
  }

  if (nextText === originalText) {
    return {
      action: "unchanged",
      description: `${relativeTarget} already configures @apical-ts/content-mapper`,
      file: targetPath,
    };
  }

  if (!options.dryRun) {
    await writeFile(targetPath, nextText, "utf8");
  }

  return {
    action: "update",
    description: canUsePreset
      ? `Add ${PRESET_EXTENDS_SPECIFIER} to ${relativeTarget}`
      : `Configure @apical-ts/content-mapper in ${relativeTarget}`,
    file: targetPath,
  };
}

function resolveGitignoreEntry(cwd: string, cacheDir?: string): string {
  if (!cacheDir) {
    return ".apical";
  }
  const resolvedCache = path.resolve(cwd, cacheDir);
  const rel = path.relative(cwd, resolvedCache);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return ".apical";
  }
  return rel.split(path.sep).join("/");
}

async function patchGitignore(
  detection: ProjectDetection,
  options: InitOptions,
): Promise<InitFileAction> {
  const gitignorePath = path.join(detection.cwd, ".gitignore");
  const entry = resolveGitignoreEntry(detection.cwd, options.cacheDir);
  const normalizedTarget = entry.replace(/^\/+/, "").replace(/\/+$/, "");

  if (!existsSync(gitignorePath)) {
    if (!options.dryRun) {
      await writeFile(gitignorePath, `${entry}\n`, "utf8");
    }
    return {
      action: "create",
      description: `Create .gitignore with ${entry}`,
      file: gitignorePath,
    };
  }

  const content = await readFile(gitignorePath, "utf8");
  const lines = content.split(/\r?\n/);
  const alreadyIgnored = lines.some((line) => {
    const clean = line.trim().replace(/^\/+/, "").replace(/\/+$/, "");
    return clean === normalizedTarget;
  });

  if (alreadyIgnored) {
    return {
      action: "unchanged",
      description: `.gitignore already ignores ${entry}`,
      file: gitignorePath,
    };
  }

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const prefix = content.length === 0 || content.endsWith("\n") ? "" : eol;
  const nextContent = `${content}${prefix}${entry}${eol}`;

  if (!options.dryRun) {
    await writeFile(gitignorePath, nextContent, "utf8");
  }

  return {
    action: "update",
    description: `Add ${entry} to .gitignore`,
    file: gitignorePath,
  };
}

async function patchPackageScripts(
  detection: ProjectDetection,
  options: InitOptions,
): Promise<
  { action: InitFileAction; hasTypecheckScript: boolean } | undefined
> {
  const pkgPath = path.join(detection.cwd, "package.json");
  if (!existsSync(pkgPath)) {
    return undefined;
  }

  const rawText = await readFile(pkgPath, "utf8");
  const pkg = JSON.parse(rawText) as Record<string, unknown>;
  const indent = detectIndent(rawText);
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = rawText.endsWith("\n") ? eol : "";

  const scripts = isRecord(pkg["scripts"])
    ? { ...(pkg["scripts"] as Record<string, unknown>) }
    : {};
  let changed = false;
  let hasTypecheckScript = false;

  const candidateKeys = ["typecheck", "check", "type-check"];
  let foundCandidate = false;

  for (const key of candidateKeys) {
    const val = scripts[key];
    if (typeof val !== "string") {
      continue;
    }
    foundCandidate = true;
    hasTypecheckScript = true;
    if (/\btsc\b/.test(val) && !val.includes("--runExternalCode")) {
      scripts[key] = `${val} --runExternalCode`;
      changed = true;
    }
  }

  if (!foundCandidate) {
    scripts["typecheck"] = "tsc --noEmit --runExternalCode";
    changed = true;
    hasTypecheckScript = true;
  }

  if (!changed) {
    return {
      action: {
        action: "unchanged",
        description:
          "package.json typecheck script already passes --runExternalCode",
        file: pkgPath,
      },
      hasTypecheckScript,
    };
  }

  const nextPkg = { ...pkg, scripts };
  const serialized = `${JSON.stringify(nextPkg, null, indent).replace(/\n/g, eol)}${trailingNewline}`;

  if (!options.dryRun) {
    await writeFile(pkgPath, serialized, "utf8");
  }

  return {
    action: {
      action: "update",
      description: foundCandidate
        ? "Add --runExternalCode to typecheck script in package.json"
        : 'Add "typecheck": "tsc --noEmit --runExternalCode" to package.json',
      file: pkgPath,
    },
    hasTypecheckScript,
  };
}

/**
 * Sets up or updates `@apical-ts/content-mapper` configuration in a project:
 * `tsconfig.json` (preferring `@apical-ts/content-mapper/tsconfig` when no
 * custom generator options are supplied), `.gitignore`, and `package.json`
 * typecheck scripts.
 */
export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  if (
    options.extraProps !== undefined ||
    options.includeRoutes !== undefined ||
    options.includeServer !== undefined
  ) {
    normalizeGeneratorOptions({
      ...(options.extraProps !== undefined
        ? { extraProps: options.extraProps }
        : {}),
      ...(options.includeRoutes !== undefined
        ? { includeRoutes: options.includeRoutes }
        : {}),
      ...(options.includeServer !== undefined
        ? { includeServer: options.includeServer }
        : {}),
    });
  }

  const detection = detectProject(options.cwd, {
    ...(options.nodeVersion !== undefined
      ? { nodeVersion: options.nodeVersion }
      : {}),
    ...(options.tsconfig !== undefined ? { tsconfig: options.tsconfig } : {}),
  });

  const warnings: string[] = [];
  if (detection.solutionStyleNote) {
    warnings.push(detection.solutionStyleNote);
  }

  const actions: InitFileAction[] = [];
  actions.push(await patchTsconfig(detection, options, warnings));

  if (options.gitignore !== false) {
    actions.push(await patchGitignore(detection, options));
  }

  let hasTypecheckScript = false;
  if (options.scripts !== false) {
    const pkgAction = await patchPackageScripts(detection, options);
    if (pkgAction) {
      actions.push(pkgAction.action);
      hasTypecheckScript = pkgAction.hasTypecheckScript;
    }
  }

  const installCommands = buildInstallCommands(
    detection.packageManager,
    detection.dependencies,
  );
  const nextSteps = buildNextSteps(detection, hasTypecheckScript);

  return {
    actions,
    detected: detection,
    dryRun: options.dryRun === true,
    installCommands,
    nextSteps,
    warnings,
  };
}

/** Formats an `InitResult` into concise human-readable terminal output. */
export function formatInitResult(result: InitResult): string {
  const lines: string[] = [];
  lines.push(
    result.dryRun
      ? "@apical-ts/content-mapper setup (dry run):"
      : "@apical-ts/content-mapper setup:",
  );

  for (const item of result.actions) {
    const tag =
      item.action === "create"
        ? "create   "
        : item.action === "update"
          ? "update   "
          : "unchanged";
    lines.push(`  [${tag}] ${item.description}`);
  }

  if (result.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of result.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  if (result.installCommands.length > 0) {
    lines.push("");
    lines.push("Install missing/outdated dependencies:");
    for (const cmd of result.installCommands) {
      lines.push(`  ${cmd}`);
    }
  }

  if (result.nextSteps.length > 0) {
    lines.push("");
    lines.push("Next steps:");
    for (const step of result.nextSteps) {
      lines.push(`  - ${step}`);
    }
  }

  return lines.join("\n");
}
