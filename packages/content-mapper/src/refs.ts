import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface SpecFileEntry {
  /** Raw bytes of the referenced file, or `null` when the target is missing. */
  content: Buffer | null;
  /** Resolved absolute path of the referenced file. */
  filePath: string;
  /** Path relative to the entry spec directory, normalized with `/`. */
  relativePath: string;
}

export interface SpecInputs {
  /** Raw bytes of the entry spec file. */
  entryContent: Buffer;
  /**
   * Transitively referenced local `$ref` files (excluding the entry spec
   * itself), sorted deterministically by `relativePath`.
   */
  referencedFiles: SpecFileEntry[];
  /** Existing local files involved in generation (entry + referenced files). */
  watchFiles: string[];
}

const REMOTE_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const REF_KEY_PATTERN = /(?:^|[\s,{[])(?:"\$ref"|'\$ref'|\$ref)\s*:\s*/g;
const BLOCK_SCALAR_END_PATTERN = /(?:^|[\s:])[|>][+-]?\d*[+-]?\s*$/;

function stripYamlComment(line: string): string {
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

function lineIndent(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") {
    count += 1;
  }
  return count;
}

function readScalarValue(text: string): string | undefined {
  const trimmed = text.trimStart();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith('"')) {
    let result = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (ch === "\\" && i + 1 < trimmed.length) {
        result += trimmed[i + 1]!;
        i += 1;
      } else if (ch === '"') {
        return result;
      } else {
        result += ch;
      }
    }
    return undefined;
  }
  if (trimmed.startsWith("'")) {
    let result = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          result += "'";
          i += 1;
        } else {
          return result;
        }
      } else {
        result += ch;
      }
    }
    return undefined;
  }
  const stop = trimmed.search(/[,}\]]/);
  const raw = (stop === -1 ? trimmed : trimmed.slice(0, stop)).trim();
  return raw || undefined;
}

function extractRefsFromObject(document: unknown): string[] {
  const refs: string[] = [];
  const stack: unknown[] = [document];
  const visited = new Set<object>();

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }

    const ref = Reflect.get(current, "$ref");
    if (typeof ref === "string") {
      refs.push(ref);
    }

    stack.push(...Object.values(current));
  }

  return refs;
}

function extractRawYamlRefs(content: string): string[] {
  const trimmed = content.replace(/^\uFEFF/, "").trimStart();
  if (trimmed.startsWith("{")) {
    try {
      return extractRefsFromObject(JSON.parse(trimmed));
    } catch {
      // Fall through to line scanning for non-JSON YAML flow mappings.
    }
  }

  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  const refs: string[] = [];
  let blockScalarIndent: number | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmedLine = line.trim();

    if (blockScalarIndent !== undefined) {
      if (trimmedLine === "" || lineIndent(line) > blockScalarIndent) {
        continue;
      }
      blockScalarIndent = undefined;
    }

    if (trimmedLine === "" || trimmedLine.startsWith("#")) {
      continue;
    }

    const stripped = stripYamlComment(line);
    if (BLOCK_SCALAR_END_PATTERN.test(stripped)) {
      blockScalarIndent = lineIndent(line);
    }

    REF_KEY_PATTERN.lastIndex = 0;
    let match = REF_KEY_PATTERN.exec(stripped);
    while (match) {
      const valueText = stripped.slice(match.index + match[0].length);
      const inlineValue = readScalarValue(valueText);
      if (inlineValue) {
        refs.push(inlineValue);
      } else if (valueText.trim() === "") {
        // Multiline YAML scalar: `$ref:\n  ./schemas/pet.yaml`
        const keyIndent = lineIndent(line);
        for (let next = i + 1; next < lines.length; next += 1) {
          const nextLine = lines[next]!;
          const nextTrimmed = nextLine.trim();
          if (nextTrimmed === "" || nextTrimmed.startsWith("#")) {
            continue;
          }
          if (lineIndent(nextLine) > keyIndent) {
            const nextValue = readScalarValue(stripYamlComment(nextLine));
            if (nextValue) {
              refs.push(nextValue);
            }
          }
          break;
        }
      }
      match = REF_KEY_PATTERN.exec(stripped);
    }
  }

  return refs;
}

function resolveLocalRefTarget(
  rawRef: string,
  fromFile: string,
): string | undefined {
  const [rawTarget] = rawRef.split("#");
  if (!rawTarget) {
    return undefined;
  }
  if (rawTarget.startsWith("file://")) {
    try {
      return path.resolve(fileURLToPath(rawTarget));
    } catch {
      return undefined;
    }
  }
  if (
    REMOTE_SCHEME_PATTERN.test(rawTarget) &&
    !WINDOWS_DRIVE_PATTERN.test(rawTarget)
  ) {
    return undefined;
  }
  let decoded = rawTarget;
  try {
    decoded = decodeURIComponent(rawTarget);
  } catch {
    // Keep the raw path if percent-encoding is malformed.
  }
  return path.resolve(path.dirname(fromFile), decoded);
}

/**
 * Extracts resolved local file paths referenced by external `$ref` pointers in
 * an OpenAPI YAML or JSON file. Internal `#/...` pointers and remote URLs are
 * ignored.
 */
export function extractExternalRefs(
  content: string,
  filePath: string,
): string[] {
  const isJson = path.extname(filePath).toLowerCase() === ".json";
  let rawRefs: string[];
  if (isJson) {
    try {
      rawRefs = extractRefsFromObject(
        JSON.parse(content.replace(/^\uFEFF/, "")),
      );
    } catch {
      return [];
    }
  } else {
    rawRefs = extractRawYamlRefs(content);
  }

  const seen = new Set<string>();
  const targets: string[] = [];
  for (const rawRef of rawRefs) {
    const resolved = resolveLocalRefTarget(rawRef, filePath);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      targets.push(resolved);
    }
  }
  return targets;
}

/**
 * Reads `entryPath` and recursively collects all local files reachable through
 * external `$ref` pointers, so cache invalidation and bundler watch mode react
 * to changes in split specs.
 */
export async function collectSpecInputs(
  entryPath: string,
  preloadedEntryContent?: Buffer,
): Promise<SpecInputs> {
  const resolvedEntry = path.resolve(entryPath);
  const entryDir = path.dirname(resolvedEntry);
  const entryContent = preloadedEntryContent ?? (await readFile(resolvedEntry));

  const visited = new Set<string>([resolvedEntry]);
  const queue: Array<{ content: Buffer; filePath: string }> = [
    { content: entryContent, filePath: resolvedEntry },
  ];
  const referencedFiles: SpecFileEntry[] = [];
  const watchFiles: string[] = [resolvedEntry];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const targets = extractExternalRefs(
      current.content.toString("utf8"),
      current.filePath,
    );
    for (const target of targets) {
      if (visited.has(target)) {
        continue;
      }
      visited.add(target);
      const relativePath = path
        .relative(entryDir, target)
        .split(path.sep)
        .join("/");
      try {
        const refContent = await readFile(target);
        referencedFiles.push({
          content: refContent,
          filePath: target,
          relativePath,
        });
        watchFiles.push(target);
        queue.push({ content: refContent, filePath: target });
      } catch {
        // Record missing targets in the cache key without aborting so apical-ts
        // remains the source of error diagnostics and creating the file later
        // invalidates the cache.
        referencedFiles.push({
          content: null,
          filePath: target,
          relativePath,
        });
      }
    }
  }

  referencedFiles.sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );

  return { entryContent, referencedFiles, watchFiles };
}
