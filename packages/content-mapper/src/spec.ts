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

function stripLeadingDocumentPreamble(content: string): string {
  const withoutBom = content.replace(/^\uFEFF/, "");
  const lines = withoutBom.split(/\r?\n/);
  let index = 0;
  let seenDocStart = false;

  while (index < lines.length) {
    const trimmed = lines[index]!.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      index += 1;
      continue;
    }
    if (!seenDocStart && (trimmed === "---" || /^---\s+#/.test(trimmed))) {
      seenDocStart = true;
      index += 1;
      continue;
    }
    if (!seenDocStart && /^---\s+/.test(trimmed)) {
      const restOfFirstLine = trimmed.replace(/^---\s+/, "");
      return [restOfFirstLine, ...lines.slice(index + 1)].join("\n");
    }
    break;
  }

  return lines.slice(index).join("\n").trimStart();
}

function skipFlowSpaceAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]!))) {
      while (i < text.length && text[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function readFlowQuotedScalar(
  text: string,
  start: number,
): { end: number; value: string } | undefined {
  const quote = text[start];
  let value = "";
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === "\\" && i + 1 < text.length) {
        value += text[i + 1]!;
        i += 1;
      } else if (ch === '"') {
        return { end: i, value };
      } else {
        value += ch;
      }
    } else if (ch === "'") {
      if (text[i + 1] === "'") {
        value += "'";
        i += 1;
      } else {
        return { end: i, value };
      }
    } else {
      value += ch;
    }
  }
  return undefined;
}

function hasTopLevelOpenApiFlowKey(text: string): boolean {
  let braceDepth = 1;
  let bracketDepth = 0;
  let expectingKey = true;
  let i = 1;

  while (i < text.length && braceDepth > 0) {
    i = skipFlowSpaceAndComments(text, i);
    if (i >= text.length) {
      break;
    }
    const ch = text[i]!;

    if (braceDepth > 1 || bracketDepth > 0) {
      if (ch === '"' || ch === "'") {
        const quoted = readFlowQuotedScalar(text, i);
        if (!quoted) {
          return false;
        }
        i = quoted.end + 1;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth -= 1;
      } else if (ch === "[") {
        bracketDepth += 1;
      } else if (ch === "]") {
        bracketDepth -= 1;
      }
      i += 1;
      continue;
    }

    if (ch === "}") {
      break;
    }
    if (ch === ",") {
      expectingKey = true;
      i += 1;
      continue;
    }
    if (!expectingKey) {
      if (ch === '"' || ch === "'") {
        const quoted = readFlowQuotedScalar(text, i);
        if (!quoted) {
          return false;
        }
        i = quoted.end + 1;
      } else if (ch === "{") {
        braceDepth += 1;
        i += 1;
      } else if (ch === "[") {
        bracketDepth += 1;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    let key: string;
    if (ch === '"' || ch === "'") {
      const quoted = readFlowQuotedScalar(text, i);
      if (!quoted) {
        return false;
      }
      key = quoted.value;
      i = quoted.end + 1;
    } else if (ch === "{" || ch === "[" || ch === "]") {
      expectingKey = false;
      continue;
    } else {
      const keyStart = i;
      while (i < text.length && !/[:,\s{}[\]]/.test(text[i]!)) {
        i += 1;
      }
      key = text.slice(keyStart, i);
    }

    i = skipFlowSpaceAndComments(text, i);
    if (text[i] !== ":") {
      expectingKey = false;
      continue;
    }
    i = skipFlowSpaceAndComments(text, i + 1);
    if (i >= text.length) {
      break;
    }

    const valCh = text[i]!;
    if (
      valCh === "{" ||
      valCh === "[" ||
      valCh === "}" ||
      valCh === "," ||
      valCh === "]"
    ) {
      expectingKey = false;
      continue;
    }

    let val: string;
    if (valCh === '"' || valCh === "'") {
      const quoted = readFlowQuotedScalar(text, i);
      if (!quoted) {
        return false;
      }
      val = quoted.value;
      i = quoted.end + 1;
    } else {
      const valStart = i;
      while (i < text.length && !/[,}\]\s]/.test(text[i]!)) {
        i += 1;
      }
      val = text.slice(valStart, i);
    }

    if (
      (key === "openapi" || key === "swagger") &&
      RAW_VERSION_PATTERN.test(val)
    ) {
      return true;
    }
    expectingKey = false;
  }

  return false;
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
  const preambleStripped = stripLeadingDocumentPreamble(withoutBom);
  if (!preambleStripped) {
    return false;
  }

  if (preambleStripped.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(preambleStripped);
      if (typeof parsed === "object" && parsed !== null) {
        const version =
          Reflect.get(parsed, "openapi") ?? Reflect.get(parsed, "swagger");
        return typeof version === "string" && RAW_VERSION_PATTERN.test(version);
      }
    } catch {
      return hasTopLevelOpenApiFlowKey(preambleStripped);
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
