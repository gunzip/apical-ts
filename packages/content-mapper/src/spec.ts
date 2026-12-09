import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SPEC_EXTENSIONS = new Set([".yaml", ".yml"]);

/** Matches the spec files this package intercepts, for bundler filters. */
export const SPEC_EXTENSION_PATTERN = /\.ya?ml$/i;

const OPENAPI_KEY_PATTERN =
  /^(?:"(?:openapi|swagger)"|'(?:openapi|swagger)'|(?:openapi|swagger))\s*:(.*)$/;
const VERSION_SCALAR_PATTERN =
  /^(?:"\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?"|'\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?'|\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)$/;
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

/** Strips an unquoted `#` YAML comment from a single line or value. */
export function stripYamlComment(line: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          quote = undefined;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Cheap check for whether a YAML (or JSON-in-YAML) document declares a
 * top-level `openapi` or `swagger` version field.
 *
 * Used to avoid running `@apical-ts/craft` or hijacking bundler plugins for
 * non-OpenAPI `.yaml` files (configs, fixtures, `$ref` fragments).
 */
export function isOpenApiDocument(content: string): boolean {
  const withoutBom = content.replace(/^\uFEFF/, "");
  const trimmedStart = withoutBom.trimStart();
  if (!trimmedStart) {
    return false;
  }

  if (trimmedStart.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmedStart);
      if (typeof parsed === "object" && parsed !== null) {
        const version =
          Reflect.get(parsed, "openapi") ?? Reflect.get(parsed, "swagger");
        return typeof version === "string" && RAW_VERSION_PATTERN.test(version);
      }
    } catch {
      return false;
    }
    return false;
  }

  const lines = withoutBom.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = OPENAPI_KEY_PATTERN.exec(line);
    if (!match) {
      continue;
    }
    const inlineValue = stripYamlComment(match[1] ?? "").trim();
    if (inlineValue) {
      if (VERSION_SCALAR_PATTERN.test(inlineValue)) {
        return true;
      }
      continue;
    }

    // Multiline YAML value: `openapi:\n  "3.0.4"`
    for (let next = i + 1; next < lines.length; next += 1) {
      const nextLine = lines[next]!;
      const nextTrimmed = nextLine.trim();
      if (nextTrimmed === "" || nextTrimmed.startsWith("#")) {
        continue;
      }
      if (nextLine.startsWith(" ")) {
        const nextValue = stripYamlComment(nextTrimmed).trim();
        if (VERSION_SCALAR_PATTERN.test(nextValue)) {
          return true;
        }
      }
      break;
    }
  }

  return false;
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
