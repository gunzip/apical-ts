import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import yaml from "js-yaml";

const SPEC_EXTENSIONS = new Set([".yaml", ".yml"]);

/** Matches the spec files this package intercepts, for bundler filters. */
export const SPEC_EXTENSION_PATTERN = /\.ya?ml$/i;

const RAW_VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?$/;

const PARSED_FILE_CACHE_LIMIT = 256;

export type PathMatcher = RegExp | ((filePath: string) => boolean);

export interface SpecFilter {
  /** Exclude `.yaml`/`.yml` paths matching this pattern or predicate. */
  exclude?: PathMatcher;
  /** Restrict OpenAPI handling to `.yaml`/`.yml` paths matching this pattern or predicate. */
  include?: PathMatcher;
}

/** One parsed spec/fragment content payload without filesystem metadata. */
export interface ParsedSpecContent {
  /** Raw bytes the parse was produced from; content equality is authoritative. */
  bytes: Buffer;
  content: string;
  document: unknown;
  parseError?: Error;
}

/** One parsed spec/fragment file, memoized on path plus its exact bytes. */
export interface ParsedSpecFile extends ParsedSpecContent {
  mtimeMs: number;
  size: number;
}

interface ParsedYamlDocument {
  document: unknown;
  parseError?: Error;
}

const parsedFileCache = new Map<string, ParsedSpecFile>();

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

/**
 * True when an import specifier is a relative or absolute filesystem path
 * rather than a bare package specifier or `#` subpath import.
 */
export function isRelativeOrAbsolutePath(specifier: string): boolean {
  return (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith(".\\") ||
    specifier.startsWith("..\\") ||
    path.isAbsolute(specifier)
  );
}

/**
 * Parses in-memory YAML (or JSON-in-YAML) spec/fragment content without
 * touching the filesystem.
 */
export function parseSpecContent(
  content: string,
  rawBytes?: Buffer,
): ParsedSpecContent {
  const bytes = rawBytes ?? Buffer.from(content, "utf8");
  const yamlResult = parseYamlDocumentWithError(content);
  return {
    bytes,
    content,
    document: yamlResult.document,
    ...(yamlResult.parseError ? { parseError: yamlResult.parseError } : {}),
  };
}

/**
 * Reads and parses a spec/fragment file.
 *
 * Every call stats and reads the file, so edits are always picked up. The
 * cached parse is reused only when the freshly read bytes equal the bytes it
 * was produced from; `mtimeMs`/`size` are just a cheap pre-filter, since
 * timestamps can be preserved across checkouts or restored by tooling. Bounded,
 * oldest entry evicted first.
 */
export async function readSpecFile(filePath: string): Promise<ParsedSpecFile> {
  const resolved = path.resolve(filePath);
  const stats = await stat(resolved);
  const bytes = await readFile(resolved);
  const cached = parsedFileCache.get(resolved);
  if (
    cached &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.size === stats.size &&
    cached.bytes.equals(bytes)
  ) {
    // Refresh recency so the bounded cache evicts genuinely cold entries.
    parsedFileCache.delete(resolved);
    parsedFileCache.set(resolved, cached);
    return cached;
  }

  const parsedContent = parseSpecContent(bytes.toString("utf8"), bytes);
  const parsed: ParsedSpecFile = {
    ...parsedContent,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
  };
  parsedFileCache.delete(resolved);
  parsedFileCache.set(resolved, parsed);
  while (parsedFileCache.size > PARSED_FILE_CACHE_LIMIT) {
    const oldest = parsedFileCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    parsedFileCache.delete(oldest);
  }
  return parsed;
}

function matchesPath(filePath: string, matcher: PathMatcher): boolean {
  if (!(matcher instanceof RegExp)) {
    return matcher(filePath);
  }
  if (!matcher.global && !matcher.sticky) {
    return matcher.test(filePath);
  }
  /*
   * `g`/`y` matchers keep state in `lastIndex`, so a second check would resume
   * mid-string and disagree with the first one. Test a clone without those
   * flags: every match scans from index zero and the caller's regex is never
   * mutated.
   */
  const flags = matcher.flags.replace(/[gy]/g, "");
  return new RegExp(matcher.source, flags).test(filePath);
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
 * Parses a single YAML (or JSON-in-YAML) document using the default js-yaml
 * schema, so explicit tags (`!!int`, `!!str`) parse like they do in
 * `@apical-ts/craft`. The default schema does not construct arbitrary JS types.
 * Returns `undefined` for malformed or multi-document inputs.
 */
export function parseYamlDocument(content: string): unknown {
  return parseYamlDocumentWithError(content).document;
}

function parseYamlDocumentWithError(content: string): ParsedYamlDocument {
  const withoutBom = content.replace(/^\uFEFF/, "");
  try {
    return {
      document: yaml.load(withoutBom, {
        json: true,
        schema: yaml.DEFAULT_SCHEMA,
      }),
    };
  } catch (error) {
    return {
      document: undefined,
      parseError: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

const OPENAPI_YAML_HEADER_PATTERN =
  /^(?:"openapi"|'openapi'|openapi|"swagger"|'swagger'|swagger)\s*:/m;
const OPENAPI_JSON_START_PATTERN = /^\s*\{/;
const OPENAPI_JSON_FIELD_PATTERN =
  /[{,\s]"(?:openapi|swagger)"\s*:\s*"?\d+\.\d+/;

/** Re-throws YAML syntax diagnostics for documents that identify as OpenAPI. */
export function assertOpenApiYamlValid(
  spec: Pick<ParsedSpecContent, "content" | "parseError">,
): void {
  if (!spec.parseError) {
    return;
  }
  const withoutBom = spec.content.replace(/^\uFEFF/, "");
  if (
    OPENAPI_YAML_HEADER_PATTERN.test(withoutBom) ||
    (OPENAPI_JSON_START_PATTERN.test(withoutBom) &&
      OPENAPI_JSON_FIELD_PATTERN.test(withoutBom))
  ) {
    throw spec.parseError;
  }
}

/*
 * The default schema resolves `openapi: 3.1` and `swagger: 2.0` to numbers,
 * while `openapi: 3.0.4` stays a string. Both shapes are valid versions;
 * booleans, objects and arbitrary strings are not.
 */
function isOpenApiVersion(version: unknown): boolean {
  if (typeof version === "number") {
    return Number.isFinite(version) && version >= 1;
  }
  return typeof version === "string" && RAW_VERSION_PATTERN.test(version);
}

/** True when the parsed document is an OpenAPI 2.0/3.0/3.1 document. */
export function documentLooksLikeOpenApi(document: unknown): boolean {
  if (
    typeof document !== "object" ||
    document === null ||
    Array.isArray(document)
  ) {
    return false;
  }
  const version = Object.hasOwn(document, "openapi")
    ? Reflect.get(document, "openapi")
    : Object.hasOwn(document, "swagger")
      ? Reflect.get(document, "swagger")
      : undefined;
  return isOpenApiVersion(version);
}

/**
 * Cheap check for whether a YAML (or JSON-in-YAML) document declares a
 * top-level `openapi` or `swagger` version field.
 *
 * Used to avoid running `@apical-ts/craft` or hijacking bundler plugins for
 * non-OpenAPI `.yaml` files (configs, fixtures, `$ref` fragments).
 */
export function isOpenApiDocument(content: string): boolean {
  return documentLooksLikeOpenApi(parseYamlDocument(content));
}

/**
 * Returns true when `filePath` exists on disk and contains an OpenAPI/Swagger
 * document header. Non-existent paths and non-OpenAPI YAML files return false.
 * Reuses `readSpecFile`, so each revision is read and parsed once.
 */
export async function isOpenApiFile(filePath: string): Promise<boolean> {
  let spec: ParsedSpecFile;
  try {
    spec = await readSpecFile(filePath);
  } catch {
    return false;
  }
  assertOpenApiYamlValid(spec);
  return documentLooksLikeOpenApi(spec.document);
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

/**
 * Relative module specifier from `fromFile` to `targetFile`.
 *
 * `options.url` percent-encodes each path segment for URL-based resolvers (the
 * Node ESM hook); the default keeps the raw relative path for Rollup/esbuild,
 * which treat specifiers as literal filesystem paths.
 */
export function moduleSpecifier(
  fromFile: string,
  targetFile: string,
  options: { url?: boolean } = {},
): string {
  const rawRelative = path.relative(path.dirname(fromFile), targetFile);
  if (path.isAbsolute(rawRelative)) {
    return pathToFileURL(targetFile).href;
  }
  const relative = rawRelative.split(path.sep).join("/");
  const prefixed = relative.startsWith("../") ? relative : `./${relative}`;
  if (!options.url) {
    return prefixed;
  }
  return prefixed
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}
