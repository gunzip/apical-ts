import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { parseJsonc } from "./jsonc.js";
import {
  normalizeGeneratorOptions,
  type ExtraPropsMode,
  type GeneratorOptions,
  type StringFormatOverride,
} from "./options.js";
import type { EnsureGeneratedOptions } from "./generator.js";

export const CONTENT_MAPPER_PACKAGE_NAME = "@apical-ts/content-mapper";

const KNOWN_MAPPER_OPTION_KEYS = new Set([
  "baseDir",
  "cacheDir",
  "extraProps",
  "formatOverrides",
  "includeRoutes",
  "includeServer",
]);

export interface TsconfigMapperOptions {
  baseDir: string;
  cacheDir?: string;
  extraProps?: ExtraPropsMode;
  formatOverrides?: StringFormatOverride[];
  includeRoutes?: boolean;
  includeServer?: boolean;
  tsconfigPath: string;
}

export interface ContentMapperEntry {
  extensions?: unknown;
  include?: unknown;
  options?: unknown;
  package?: unknown;
}

export interface ResolvedTsconfig {
  compilerOptions: Record<string, unknown>;
  contentMappers?: unknown;
  contentMappersSourcePath?: string;
  extendsChain: string[];
  files?: unknown;
  references?: unknown;
  tsconfigPath: string;
}

export interface LoadTsconfigOptions {
  baseDir?: string;
  tsconfig?: string | false;
}

export interface MergeTsconfigInput extends GeneratorOptions {
  baseDir?: string;
  cacheDir?: string;
  pruneGraceMs?: number;
  tsconfig?: string | false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasNodeModulesSegment(target: string): boolean {
  return target.split(/[\\/]/).some((segment) => segment === "node_modules");
}

/**
 * Walks upward from `startDir` looking for `tsconfig.json`, stopping at the
 * filesystem root or before inspecting inside `node_modules`.
 */
export function findNearestTsconfig(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  if (isFile(current)) {
    current = path.dirname(current);
  }

  for (;;) {
    if (
      path.basename(current) === "node_modules" ||
      hasNodeModulesSegment(current)
    ) {
      return undefined;
    }
    const candidate = path.join(current, "tsconfig.json");
    if (isFile(candidate)) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function isPathSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith(".\\") ||
    specifier.startsWith("..\\") ||
    specifier === "." ||
    specifier === ".." ||
    path.isAbsolute(specifier)
  );
}

function resolveFileOrTsconfigCandidate(candidate: string): string | undefined {
  if (isFile(candidate)) {
    return candidate;
  }
  if (!candidate.endsWith(".json") && isFile(`${candidate}.json`)) {
    return `${candidate}.json`;
  }
  if (isDirectory(candidate)) {
    const nested = path.join(candidate, "tsconfig.json");
    if (isFile(nested)) {
      return nested;
    }
  }
  return undefined;
}

function resolveExtendsTarget(
  specifier: string,
  fromTsconfigPath: string,
): string {
  const trimmed = specifier.trim();
  if (!trimmed) {
    throw new Error(`Invalid empty extends entry in ${fromTsconfigPath}`);
  }

  if (isPathSpecifier(trimmed)) {
    const base = path.resolve(path.dirname(fromTsconfigPath), trimmed);
    const resolved = resolveFileOrTsconfigCandidate(base);
    if (resolved) {
      return resolved;
    }
    throw new Error(
      `Cannot resolve tsconfig extends "${specifier}" from ${fromTsconfigPath}`,
    );
  }

  const req = createRequire(path.resolve(fromTsconfigPath));
  const candidates = [trimmed];
  if (!trimmed.endsWith(".json")) {
    candidates.push(`${trimmed}.json`, `${trimmed}/tsconfig.json`);
  }
  for (const candidate of candidates) {
    try {
      const resolved = req.resolve(candidate);
      if (isFile(resolved)) {
        return resolved;
      }
    } catch {
      // Try next candidate.
    }
  }

  throw new Error(
    `Cannot resolve tsconfig extends "${specifier}" from ${fromTsconfigPath}`,
  );
}

/**
 * Parses a `tsconfig.json` and resolves its `extends` chain (including
 * relative files and package presets), merging `compilerOptions` and keeping the
 * winning `contentMappers` declaration alongside its declaring file path.
 */
export function resolveTsconfigChain(
  tsconfigPath: string,
  activeStack: Set<string> = new Set(),
): ResolvedTsconfig {
  const resolvedPath = path.resolve(tsconfigPath);
  if (activeStack.has(resolvedPath)) {
    throw new Error(`Circular tsconfig extends detected at ${resolvedPath}`);
  }

  const rawText = readFileSync(resolvedPath, "utf8");
  const parsed = parseJsonc(rawText);
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${resolvedPath}`);
  }

  activeStack.add(resolvedPath);
  try {
    let compilerOptions: Record<string, unknown> = {};
    let contentMappers: unknown;
    let contentMappersSourcePath: string | undefined;
    const extendsChain: string[] = [];

    const rawExtends = parsed["extends"];
    const extendSpecifiers =
      typeof rawExtends === "string"
        ? [rawExtends]
        : Array.isArray(rawExtends)
          ? rawExtends.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : [];

    for (const specifier of extendSpecifiers) {
      const parentPath = resolveExtendsTarget(specifier, resolvedPath);
      const parentResolved = resolveTsconfigChain(parentPath, activeStack);
      compilerOptions = {
        ...compilerOptions,
        ...parentResolved.compilerOptions,
      };
      if (parentResolved.contentMappers !== undefined) {
        contentMappers = parentResolved.contentMappers;
        contentMappersSourcePath = parentResolved.contentMappersSourcePath;
      }
      for (const ancestor of parentResolved.extendsChain) {
        if (!extendsChain.includes(ancestor)) {
          extendsChain.push(ancestor);
        }
      }
    }

    if (isPlainObject(parsed["compilerOptions"])) {
      compilerOptions = {
        ...compilerOptions,
        ...parsed["compilerOptions"],
      };
    }

    if (parsed["contentMappers"] !== undefined) {
      contentMappers = parsed["contentMappers"];
      contentMappersSourcePath = resolvedPath;
    }

    extendsChain.push(resolvedPath);

    return {
      compilerOptions,
      ...(contentMappers !== undefined ? { contentMappers } : {}),
      ...(contentMappersSourcePath !== undefined
        ? { contentMappersSourcePath }
        : {}),
      extendsChain,
      ...(parsed["files"] !== undefined ? { files: parsed["files"] } : {}),
      ...(parsed["references"] !== undefined
        ? { references: parsed["references"] }
        : {}),
      tsconfigPath: resolvedPath,
    };
  } finally {
    activeStack.delete(resolvedPath);
  }
}

/**
 * Returns `true` when `packageValue` refers to `@apical-ts/content-mapper`,
 * either by package name or by a local relative/absolute path (such as `"."`
 * inside `tsconfig.preset.json`) whose `package.json` matches our package name.
 */
export function isApicalMapperPackage(
  packageValue: unknown,
  sourceTsconfigPath?: string,
): boolean {
  if (typeof packageValue !== "string") {
    return false;
  }
  const trimmed = packageValue.trim();
  if (trimmed === CONTENT_MAPPER_PACKAGE_NAME) {
    return true;
  }
  if (!sourceTsconfigPath || !isPathSpecifier(trimmed)) {
    return false;
  }
  const targetDir = path.resolve(path.dirname(sourceTsconfigPath), trimmed);
  const manifestPath = isFile(targetDir)
    ? path.join(path.dirname(targetDir), "package.json")
    : path.join(targetDir, "package.json");
  if (!isFile(manifestPath)) {
    return false;
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name?: unknown;
    };
    return manifest.name === CONTENT_MAPPER_PACKAGE_NAME;
  } catch {
    return false;
  }
}

/**
 * Finds the `@apical-ts/content-mapper` entry inside a `contentMappers` array.
 */
export function extractApicalMapperEntry(
  contentMappers: unknown,
  sourceTsconfigPath?: string,
): ContentMapperEntry | undefined {
  if (!Array.isArray(contentMappers)) {
    return undefined;
  }
  for (const entry of contentMappers) {
    if (
      isPlainObject(entry) &&
      isApicalMapperPackage(entry["package"], sourceTsconfigPath)
    ) {
      return entry as ContentMapperEntry;
    }
  }
  return undefined;
}

/** Resolves solution-style `references` paths to concrete tsconfig files. */
export function resolveTsconfigReferences(
  resolved: ResolvedTsconfig,
): string[] {
  if (!Array.isArray(resolved.references)) {
    return [];
  }
  const baseDir = path.dirname(resolved.tsconfigPath);
  const targets: string[] = [];
  for (const ref of resolved.references) {
    if (!isPlainObject(ref) || typeof ref["path"] !== "string") {
      continue;
    }
    const candidate = path.resolve(baseDir, ref["path"]);
    const fileTarget = resolveFileOrTsconfigCandidate(candidate);
    if (fileTarget) {
      targets.push(fileTarget);
    }
  }
  return targets;
}

function isSolutionStyleRoot(resolved: ResolvedTsconfig): boolean {
  return (
    Array.isArray(resolved.files) &&
    resolved.files.length === 0 &&
    Array.isArray(resolved.references) &&
    resolved.references.length > 0
  );
}

function extractMapperOptionsFromResolved(
  resolved: ResolvedTsconfig,
): TsconfigMapperOptions | undefined {
  const entry = extractApicalMapperEntry(
    resolved.contentMappers,
    resolved.contentMappersSourcePath ?? resolved.tsconfigPath,
  );
  if (!entry) {
    return undefined;
  }

  const configDir = path.dirname(resolved.tsconfigPath);
  const rawOptions = entry.options;
  if (rawOptions === undefined) {
    return {
      baseDir: configDir,
      tsconfigPath: resolved.tsconfigPath,
    };
  }
  if (!isPlainObject(rawOptions)) {
    throw new Error(
      `Invalid contentMappers[].options in ${resolved.tsconfigPath}: expected an object.`,
    );
  }

  for (const key of Object.keys(rawOptions)) {
    if (!KNOWN_MAPPER_OPTION_KEYS.has(key)) {
      throw new Error(
        `Unknown content mapper option "${key}" in ${resolved.tsconfigPath}.`,
      );
    }
  }

  let baseDir = configDir;
  const rawBaseDir = rawOptions["baseDir"];
  if (rawBaseDir !== undefined) {
    if (typeof rawBaseDir !== "string" || !rawBaseDir.trim()) {
      throw new Error(
        `Invalid content mapper option "baseDir" in ${resolved.tsconfigPath}: expected a non-empty string.`,
      );
    }
    baseDir = path.resolve(configDir, rawBaseDir.trim());
  }

  let cacheDir: string | undefined;
  const rawCacheDir = rawOptions["cacheDir"];
  if (rawCacheDir !== undefined) {
    if (typeof rawCacheDir !== "string" || !rawCacheDir.trim()) {
      throw new Error(
        `Invalid content mapper option "cacheDir" in ${resolved.tsconfigPath}: expected a non-empty string.`,
      );
    }
    cacheDir = path.resolve(baseDir, rawCacheDir.trim());
  }

  const normalized = normalizeGeneratorOptions(
    {
      ...(rawOptions["extraProps"] !== undefined
        ? {
            extraProps: rawOptions[
              "extraProps"
            ] as GeneratorOptions["extraProps"],
          }
        : {}),
      ...(rawOptions["formatOverrides"] !== undefined
        ? {
            formatOverrides: rawOptions[
              "formatOverrides"
            ] as GeneratorOptions["formatOverrides"],
          }
        : {}),
      ...(rawOptions["includeRoutes"] !== undefined
        ? {
            includeRoutes: rawOptions[
              "includeRoutes"
            ] as GeneratorOptions["includeRoutes"],
          }
        : {}),
      ...(rawOptions["includeServer"] !== undefined
        ? {
            includeServer: rawOptions[
              "includeServer"
            ] as GeneratorOptions["includeServer"],
          }
        : {}),
    },
    baseDir,
  );

  return {
    baseDir,
    ...(cacheDir !== undefined ? { cacheDir } : {}),
    ...(normalized.extraProps !== undefined
      ? { extraProps: normalized.extraProps }
      : {}),
    ...(normalized.formatOverrides.length > 0
      ? { formatOverrides: normalized.formatOverrides }
      : {}),
    ...(rawOptions["includeRoutes"] !== undefined
      ? { includeRoutes: normalized.includeRoutes }
      : {}),
    ...(rawOptions["includeServer"] !== undefined
      ? { includeServer: normalized.includeServer }
      : {}),
    tsconfigPath: resolved.tsconfigPath,
  };
}

function stableMapperOptionsKey(opts: TsconfigMapperOptions): string {
  return JSON.stringify({
    cacheDir: opts.cacheDir ?? null,
    extraProps: opts.extraProps ?? null,
    formatOverrides: opts.formatOverrides ?? [],
    includeRoutes: opts.includeRoutes === true,
    includeServer: opts.includeServer === true,
  });
}

function loadFromResolvedOrReferences(
  resolved: ResolvedTsconfig,
): TsconfigMapperOptions | undefined {
  const direct = extractMapperOptionsFromResolved(resolved);
  if (direct) {
    return direct;
  }

  if (!isSolutionStyleRoot(resolved)) {
    return undefined;
  }

  const candidates: TsconfigMapperOptions[] = [];
  for (const refPath of resolveTsconfigReferences(resolved)) {
    try {
      const refResolved = resolveTsconfigChain(refPath);
      const refOpts = extractMapperOptionsFromResolved(refResolved);
      if (refOpts) {
        candidates.push(refOpts);
      }
    } catch {
      // Ignore unreadable/broken sibling reference while probing.
    }
  }

  if (candidates.length === 0) {
    return undefined;
  }
  if (candidates.length === 1) {
    return candidates[0];
  }
  const firstKey = stableMapperOptionsKey(candidates[0]!);
  if (candidates.every((item) => stableMapperOptionsKey(item) === firstKey)) {
    return candidates[0];
  }
  return undefined;
}

/**
 * Loads `@apical-ts/content-mapper` options declared in `tsconfig.json`
 * (including inherited `extends` presets and unambiguous solution-style
 * `references`).
 */
export function loadTsconfigMapperOptions(
  options?: LoadTsconfigOptions,
): TsconfigMapperOptions | undefined {
  if (options?.tsconfig === false) {
    return undefined;
  }

  const searchBase = path.resolve(options?.baseDir ?? process.cwd());

  if (typeof options?.tsconfig === "string") {
    const explicitPath = path.resolve(searchBase, options.tsconfig);
    if (!isFile(explicitPath)) {
      throw new Error(`Configured tsconfig file not found: ${explicitPath}`);
    }
    const resolved = resolveTsconfigChain(explicitPath);
    return loadFromResolvedOrReferences(resolved);
  }

  const discovered = findNearestTsconfig(searchBase);
  if (!discovered) {
    return undefined;
  }

  let resolved: ResolvedTsconfig;
  try {
    resolved = resolveTsconfigChain(discovered);
  } catch {
    return undefined;
  }

  return loadFromResolvedOrReferences(resolved);
}

/**
 * Merges options discovered from `tsconfig.json` with explicit JS/TS options
 * (e.g. from `apicalOas()`, `apicalOasRollup()`, or `registerHook()`), letting
 * explicit options win while preserving each source's path resolution base.
 */
export function mergeWithTsconfigOptions(
  explicit: MergeTsconfigInput = {},
  fallbackBaseDir?: string,
): EnsureGeneratedOptions {
  const fromTsconfig = loadTsconfigMapperOptions({
    baseDir: explicit.baseDir ?? fallbackBaseDir,
    tsconfig: explicit.tsconfig,
  });

  const explicitBaseDir = path.resolve(
    explicit.baseDir ?? fallbackBaseDir ?? process.cwd(),
  );
  const effectiveBaseDir =
    explicit.baseDir ?? fromTsconfig?.baseDir ?? fallbackBaseDir;

  const cacheDir =
    explicit.cacheDir !== undefined
      ? path.resolve(explicitBaseDir, explicit.cacheDir)
      : fromTsconfig?.cacheDir;

  const extraProps = explicit.extraProps ?? fromTsconfig?.extraProps;

  const formatOverrides =
    explicit.formatOverrides !== undefined
      ? normalizeGeneratorOptions(
          { formatOverrides: explicit.formatOverrides },
          explicitBaseDir,
        ).formatOverrides
      : fromTsconfig?.formatOverrides;

  const includeRoutes = explicit.includeRoutes ?? fromTsconfig?.includeRoutes;
  const includeServer = explicit.includeServer ?? fromTsconfig?.includeServer;

  return {
    ...(effectiveBaseDir !== undefined ? { baseDir: effectiveBaseDir } : {}),
    ...(cacheDir !== undefined ? { cacheDir } : {}),
    ...(extraProps !== undefined ? { extraProps } : {}),
    ...(formatOverrides && formatOverrides.length > 0
      ? { formatOverrides }
      : {}),
    ...(includeRoutes !== undefined ? { includeRoutes } : {}),
    ...(includeServer !== undefined ? { includeServer } : {}),
    ...(explicit.pruneGraceMs !== undefined
      ? { pruneGraceMs: explicit.pruneGraceMs }
      : {}),
  };
}
