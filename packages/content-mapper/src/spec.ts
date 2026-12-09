import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import yaml from "js-yaml";

const SPEC_EXTENSIONS = new Set([".yaml", ".yml"]);

/** Matches the spec files this package intercepts, for bundler filters. */
export const SPEC_EXTENSION_PATTERN = /\.ya?ml$/i;

const RAW_VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?$/;

export type PathMatcher = RegExp | ((filePath: string) => boolean);

export interface SpecFilter {
  /** Exclude `.yaml`/`.yml` paths matching this pattern or predicate. */
  exclude?: PathMatcher;
  /** Restrict OpenAPI handling to `.yaml`/`.yml` paths matching this pattern or predicate. */
  include?: PathMatcher;
}

/**
 * Whether an import specifier should be resolved as an OpenAPI document.
 *
 * Query suffixes (`./spec.yaml?raw`) are bundler requests for the raw file, not
 * for the generated client, so they are left alone.
 */
export function isSpecId(id: string): boolean {
  if (id.includes("?")) {
    return false;
  }
  return SPEC_EXTENSIONS.has(path.extname(id).toLowerCase());
}

function matchesPath(filePath: string, matcher: PathMatcher): boolean {
  return matcher instanceof RegExp ? matcher.test(filePath) : matcher(filePath);
}

/**
 * Applies optional `include` / `exclude` matchers to a resolved spec path.
 */
export function matchesSpecFilter(
  filePath: string,
  filter?: SpecFilter,
): boolean {
  if (filter?.include && !matchesPath(filePath, filter.include)) {
    return false;
  }
  if (filter?.exclude && matchesPath(filePath, filter.exclude)) {
    return false;
  }
  return true;
}

/**
 * Parses a single YAML (or JSON-in-YAML) document using `FAILSAFE_SCHEMA`, so
 * unquoted scalars like `swagger: 2.0` stay strings and unsafe JS tags are
 * rejected. Returns `undefined` for malformed or multi-document inputs.
 */
export function parseYamlDocument(content: string): unknown {
  const withoutBom = content.replace(/^\uFEFF/, "");
  try {
    return yaml.load(withoutBom, {
      json: true,
      schema: yaml.FAILSAFE_SCHEMA,
    });
  } catch {
    return undefined;
  }
}

/**
 * Cheap check for whether a YAML (or JSON-in-YAML) document declares a
 * top-level `openapi` or `swagger` version field.
 *
 * Used to avoid running `@apical-ts/craft` or hijacking bundler plugins for
 * non-OpenAPI `.yaml` files (configs, fixtures, `$ref` fragments).
 */
export function isOpenApiDocument(content: string): boolean {
  const parsed = parseYamlDocument(content);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const version = Object.hasOwn(parsed, "openapi")
    ? Reflect.get(parsed, "openapi")
    : Object.hasOwn(parsed, "swagger")
      ? Reflect.get(parsed, "swagger")
      : undefined;
  return typeof version === "string" && RAW_VERSION_PATTERN.test(version);
}

/**
 * Returns true when `filePath` exists on disk and contains an OpenAPI/Swagger
 * document header. Non-existent paths and non-OpenAPI YAML files return false.
 */
export async function isOpenApiFile(filePath: string): Promise<boolean> {
  try {
    const content = await readFile(filePath, "utf8");
    return isOpenApiDocument(content);
  } catch {
    return false;
  }
}

/**
 * Resolves a specifier to an absolute path, the way a bundler would: relative
 * to the importer when there is one, otherwise to the resolution root.
 */
export function resolveSpecPath(
  source: string,
  importer?: string,
  resolveDir?: string,
): string {
  const base = importer
    ? path.dirname(importer)
    : (resolveDir ?? process.cwd());
  return path.resolve(base, source);
}

/** Relative import specifier, always prefixed so it stays relative. */
export function moduleSpecifier(fromFile: string, targetFile: string): string {
  const rawRelative = path.relative(path.dirname(fromFile), targetFile);
  if (path.isAbsolute(rawRelative)) {
    return pathToFileURL(targetFile).href;
  }
  const relative = rawRelative.split(path.sep).join("/");
  return relative.startsWith("../") ? relative : `./${relative}`;
}
