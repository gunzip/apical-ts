import path from "node:path";

import { sanitizeIdentifier } from "./identifier.js";

export type ExtraPropsMode = "strip" | "loose" | "strict";

export type StringFormatOverrideImport =
  | { kind: "module"; specifier: string }
  | { kind: "path"; path: string };

export interface StringFormatOverride {
  format: string;
  import: StringFormatOverrideImport;
  importName: string;
}

export type FormatOverridesInput =
  | Record<string, string>
  | ReadonlyArray<StringFormatOverride>;

export interface GeneratorOptions {
  /** Controls how additional properties on object schemas are validated (`"strip"` by default). */
  extraProps?: ExtraPropsMode;
  /** Maps OpenAPI string `format` names to custom Zod schema imports. */
  formatOverrides?: FormatOverridesInput;
  /** Also re-exports the generated route metadata under the `routes` namespace (off by default). */
  includeRoutes?: boolean;
  /** Also generates server operation wrappers and re-exports them under the `server` namespace (off by default). */
  includeServer?: boolean;
}

export interface NormalizedGeneratorOptions {
  extraProps?: ExtraPropsMode;
  formatOverrides: StringFormatOverride[];
  includeRoutes: boolean;
  includeServer: boolean;
}

/**
 * Validation error thrown when generator options are malformed, carrying the
 * JSON path of the offending option for `optionDiagnostics`.
 */
export class OptionValidationError extends Error {
  readonly path: Array<string | number>;

  constructor(message: string, optionPath: Array<string | number>) {
    super(message);
    this.name = "OptionValidationError";
    this.path = optionPath;
  }
}

const VALID_EXTRA_PROPS = new Set<ExtraPropsMode>(["strip", "loose", "strict"]);
const VALID_IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const URL_SPECIAL_CHARACTER_PATTERN = /[#?%]/;
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point of this check.
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFilePathSource(source: string): boolean {
  return (
    source.startsWith("./") ||
    source.startsWith("../") ||
    source.startsWith(".\\") ||
    source.startsWith("..\\") ||
    path.isAbsolute(source)
  );
}

/**
 * Infers the named export to import when the user omits `#<export>`.
 *
 * It delegates to the local `sanitizeIdentifier` (a copy of the helper in the
 * private `@apical-ts/core-utils` package) and then promotes the result to
 * PascalCase, which is exactly how
 * `@apical-ts/craft` infers `--format` export names. Reusing that helper keeps
 * the content mapper and the CLI producing identical generated types,
 * including the `Schema` suffix applied to reserved keywords (`class` ->
 * `ClassSchema`) and the `_` prefix for names starting with a digit.
 */
function inferImportName(importTarget: string): string {
  const exportSeparator = importTarget.lastIndexOf("#");
  const withoutExport =
    exportSeparator > 0 && exportSeparator < importTarget.length - 1
      ? importTarget.slice(0, exportSeparator)
      : importTarget;
  const baseName = path.basename(withoutExport);
  const extension = path.extname(baseName);
  const inferredBaseName = extension
    ? baseName.slice(0, -extension.length)
    : baseName;

  try {
    const identifier = sanitizeIdentifier(inferredBaseName);
    return identifier.charAt(0).toUpperCase() + identifier.slice(1);
  } catch {
    throw new Error(
      `Unable to infer an export name from "${importTarget}". Append #<export> to specify it explicitly.`,
    );
  }
}

/**
 * Rejects path overrides whose generated-relative import cannot survive
 * module resolution. Craft emits these imports literally, so URL syntax and
 * percent escapes must be checked from the generated schema directory.
 */
export function assertUrlSafeFormatOverridePaths(
  overrides: readonly StringFormatOverride[],
  generatedSchemaDir: string,
): void {
  for (const override of overrides) {
    if (override.import.kind !== "path") {
      continue;
    }

    const relativeTarget = path.relative(
      generatedSchemaDir,
      override.import.path,
    );
    const urlCharacter = URL_SPECIAL_CHARACTER_PATTERN.exec(relativeTarget);
    if (!urlCharacter && !CONTROL_CHARACTER_PATTERN.test(relativeTarget)) {
      continue;
    }
    const offending = urlCharacter
      ? `"${urlCharacter[0]}"`
      : "a control character";
    throw new OptionValidationError(
      `Invalid formatOverride path "${relativeTarget}" for format "${override.format}": Node reads ${offending} in a module specifier as URL syntax (a fragment, query, or percent escape), so the generated import would resolve to the wrong file or fail to load. Rename the file so its path relative to the generated schema contains no "#", "?", "%", or control characters.`,
      ["formatOverrides", override.format],
    );
  }
}

function parseOverrideMapping(
  rawFormat: string,
  mapping: string,
  baseDir: string,
): StringFormatOverride {
  const optionPath: Array<string | number> = ["formatOverrides", rawFormat];
  const format = rawFormat.trim();
  if (!format) {
    throw new OptionValidationError(
      "Format override key must be a non-empty string.",
      optionPath,
    );
  }

  const trimmedMapping = mapping.trim();
  if (!trimmedMapping) {
    throw new OptionValidationError(
      `Invalid formatOverride for "${format}": target must be a non-empty string.`,
      optionPath,
    );
  }

  const exportSeparator = trimmedMapping.lastIndexOf("#");
  const hasExport = exportSeparator > 0;
  const explicitExport = hasExport
    ? trimmedMapping.slice(exportSeparator + 1).trim()
    : undefined;

  if (hasExport && !explicitExport) {
    throw new OptionValidationError(
      `Invalid formatOverride "${mapping}" for "${format}": missing export name after "#".`,
      optionPath,
    );
  }
  if (explicitExport && !VALID_IDENTIFIER.test(explicitExport)) {
    throw new OptionValidationError(
      `Invalid export name "${explicitExport}" in formatOverride for "${format}".`,
      optionPath,
    );
  }

  const rawSource = (
    hasExport ? trimmedMapping.slice(0, exportSeparator) : trimmedMapping
  ).trim();
  if (!rawSource) {
    throw new OptionValidationError(
      `Invalid formatOverride "${mapping}" for "${format}": import source cannot be empty.`,
      optionPath,
    );
  }

  let importName: string;
  try {
    importName = explicitExport ?? inferImportName(trimmedMapping);
  } catch (error) {
    throw new OptionValidationError(
      error instanceof Error ? error.message : String(error),
      optionPath,
    );
  }
  // Path overrides are resolved here, while their URL-safety relative to the
  // generated schema directory is validated in
  // `assertUrlSafeFormatOverridePaths`. Module specifiers keep `#` and `?`
  // (e.g. `#tax/code` subpath imports), so only paths are restricted.
  const source: StringFormatOverrideImport = isFilePathSource(rawSource)
    ? { kind: "path", path: path.resolve(baseDir, rawSource) }
    : { kind: "module", specifier: rawSource };

  return { format, import: source, importName };
}

function normalizeOverrideEntry(
  entry: unknown,
  baseDir: string,
  index: number,
): StringFormatOverride {
  const entryPath: Array<string | number> = ["formatOverrides", index];
  if (!isRecord(entry)) {
    throw new OptionValidationError(
      "Invalid formatOverrides entry: expected an object.",
      entryPath,
    );
  }

  const rawFormat = entry["format"];
  if (typeof rawFormat !== "string" || !rawFormat.trim()) {
    throw new OptionValidationError(
      "Invalid formatOverrides entry: format must be a non-empty string.",
      [...entryPath, "format"],
    );
  }
  const format = rawFormat.trim();

  const importName = entry["importName"];
  if (typeof importName !== "string" || !VALID_IDENTIFIER.test(importName)) {
    throw new OptionValidationError(
      `Invalid importName "${String(importName)}" in formatOverrides for "${format}".`,
      [...entryPath, "importName"],
    );
  }

  const importSpec = entry["import"];
  if (!isRecord(importSpec)) {
    throw new OptionValidationError(
      `Invalid import descriptor in formatOverrides for "${format}".`,
      [...entryPath, "import"],
    );
  }

  const kind = importSpec["kind"];
  if (kind === "module") {
    const specifier = importSpec["specifier"];
    if (typeof specifier !== "string" || !specifier.trim()) {
      throw new OptionValidationError(
        `Invalid module specifier in formatOverrides for "${format}".`,
        [...entryPath, "import", "specifier"],
      );
    }
    return {
      format,
      import: { kind: "module", specifier: specifier.trim() },
      importName,
    };
  }

  if (kind === "path") {
    const targetPath = importSpec["path"];
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      throw new OptionValidationError(
        `Invalid import path in formatOverrides for "${format}".`,
        [...entryPath, "import", "path"],
      );
    }
    return {
      format,
      import: { kind: "path", path: path.resolve(baseDir, targetPath.trim()) },
      importName,
    };
  }

  throw new OptionValidationError(
    `Invalid import kind "${String(kind)}" in formatOverrides for "${format}".`,
    [...entryPath, "import", "kind"],
  );
}

/**
 * Normalizes `@apical-ts/craft` generator options, resolving any relative
 * `formatOverrides` filesystem paths against `baseDir`.
 *
 * Generated-relative path safety is validated separately once the selected
 * cache location is known. Module specifiers are exempt because `#`-prefixed
 * subpath imports are legitimate package specifiers.
 */
export function normalizeGeneratorOptions(
  options?: GeneratorOptions,
  baseDir: string = process.cwd(),
): NormalizedGeneratorOptions {
  let extraProps: ExtraPropsMode | undefined;
  if (options?.extraProps !== undefined) {
    if (
      typeof options.extraProps !== "string" ||
      !VALID_EXTRA_PROPS.has(options.extraProps)
    ) {
      throw new OptionValidationError(
        `Invalid extraProps "${String(options.extraProps)}": expected "strip", "loose", or "strict".`,
        ["extraProps"],
      );
    }
    extraProps = options.extraProps;
  }

  const includeFlags = [
    ["includeRoutes", options?.includeRoutes],
    ["includeServer", options?.includeServer],
  ] as const;
  for (const [name, value] of includeFlags) {
    if (value !== undefined && typeof value !== "boolean") {
      throw new OptionValidationError(
        `Invalid ${name} "${String(value)}": expected a boolean.`,
        [name],
      );
    }
  }

  const rawOverrides = options?.formatOverrides;
  const overrides: StringFormatOverride[] = [];
  const seenFormats = new Set<string>();

  if (rawOverrides !== undefined) {
    if (Array.isArray(rawOverrides)) {
      for (let i = 0; i < rawOverrides.length; i += 1) {
        const normalized = normalizeOverrideEntry(rawOverrides[i], baseDir, i);
        if (seenFormats.has(normalized.format)) {
          throw new OptionValidationError(
            `Duplicate formatOverride for "${normalized.format}".`,
            ["formatOverrides", i, "format"],
          );
        }
        seenFormats.add(normalized.format);
        overrides.push(normalized);
      }
    } else if (isRecord(rawOverrides)) {
      for (const [format, target] of Object.entries(rawOverrides)) {
        if (typeof target !== "string") {
          throw new OptionValidationError(
            `Invalid formatOverride for "${format}": expected a string.`,
            ["formatOverrides", format],
          );
        }
        const normalized = parseOverrideMapping(format, target, baseDir);
        if (seenFormats.has(normalized.format)) {
          throw new OptionValidationError(
            `Duplicate formatOverride for "${normalized.format}".`,
            ["formatOverrides", format],
          );
        }
        seenFormats.add(normalized.format);
        overrides.push(normalized);
      }
    } else {
      throw new OptionValidationError(
        "Invalid formatOverrides: expected an object map or an array.",
        ["formatOverrides"],
      );
    }
  }

  overrides.sort((a, b) =>
    a.format < b.format ? -1 : a.format > b.format ? 1 : 0,
  );

  return {
    ...(extraProps !== undefined ? { extraProps } : {}),
    formatOverrides: overrides,
    includeRoutes: options?.includeRoutes === true,
    includeServer: options?.includeServer === true,
  };
}
