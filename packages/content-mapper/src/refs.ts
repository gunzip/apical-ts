import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseYamlDocument } from "./spec.js";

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
  /**
   * Existing local files involved in generation (entry + referenced files),
   * followed by the nearest existing directory of any missing `$ref` target, so
   * creating it invalidates the build.
   */
  watchFiles: string[];
}

const REMOTE_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;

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
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push(current[i]);
      }
      continue;
    }

    if (Object.hasOwn(current, "$ref")) {
      const ref = Reflect.get(current, "$ref");
      if (typeof ref === "string") {
        refs.push(ref);
      }
    }

    const values = Object.values(current);
    for (let i = values.length - 1; i >= 0; i -= 1) {
      stack.push(values[i]);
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

function parseDocument(content: string, filePath: string): unknown {
  if (path.extname(filePath).toLowerCase() === ".json") {
    try {
      return JSON.parse(content.replace(/^\uFEFF/, ""));
    } catch {
      return undefined;
    }
  }
  return parseYamlDocument(content);
}

/**
 * Extracts resolved local file paths referenced by external `$ref` pointers in
 * an OpenAPI YAML or JSON file. Internal `#/...` pointers and remote URLs are
 * ignored.
 *
 * `document` lets a caller that already parsed the same revision skip the
 * parse; when it is omitted `content` is parsed here.
 */
export function extractExternalRefs(
  content: string,
  filePath: string,
  document?: unknown,
): string[] {
  const parsed =
    document === undefined ? parseDocument(content, filePath) : document;
  const rawRefs = extractRefsFromObject(parsed);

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

/*
 * Nearest directory at or above `filePath` that exists on disk. Watching it
 * makes creating a missing `$ref` target invalidate the build, even when the
 * target sits in a directory that does not exist yet.
 */
async function nearestExistingDirectory(
  filePath: string,
): Promise<string | undefined> {
  let current = path.dirname(filePath);
  for (;;) {
    try {
      await stat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return undefined;
      }
      current = parent;
    }
  }
}

/**
 * Reads `entryPath` and recursively collects all local files reachable through
 * external `$ref` pointers, so cache invalidation and bundler watch mode react
 * to changes in split specs.
 *
 * `preloadedContent` and `preloadedDocument` let a warm cache reuse the entry
 * read/parse it already performed instead of repeating it per call site.
 */
export async function collectSpecInputs(
  entryPath: string,
  preloadedContent?: Buffer,
  preloadedDocument?: unknown,
): Promise<SpecInputs> {
  const resolvedEntry = path.resolve(entryPath);
  const entryDir = path.dirname(resolvedEntry);
  const entryContent = preloadedContent ?? (await readFile(resolvedEntry));

  const visited = new Set<string>([resolvedEntry]);
  const queue: Array<{
    content: Buffer;
    document?: unknown;
    filePath: string;
  }> = [
    {
      content: entryContent,
      document: preloadedDocument,
      filePath: resolvedEntry,
    },
  ];
  const referencedFiles: SpecFileEntry[] = [];
  const watchFiles: string[] = [resolvedEntry];
  const missingDirectories: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const targets = extractExternalRefs(
      current.content.toString("utf8"),
      current.filePath,
      current.document,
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
        const directory = await nearestExistingDirectory(target);
        if (directory && !missingDirectories.includes(directory)) {
          missingDirectories.push(directory);
        }
      }
    }
  }

  for (const directory of missingDirectories) {
    if (!watchFiles.includes(directory)) {
      watchFiles.push(directory);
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
