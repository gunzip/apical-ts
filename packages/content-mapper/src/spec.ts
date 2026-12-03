import path from "node:path";

const SPEC_EXTENSIONS = new Set([".yaml", ".yml"]);

/** Matches the spec files this package intercepts, for bundler filters. */
export const SPEC_EXTENSION_PATTERN = /\.ya?ml$/i;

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
  const relative = path
    .relative(path.dirname(fromFile), targetFile)
    .split(path.sep)
    .join("/");
  return relative.startsWith("../") ? relative : `./${relative}`;
}
