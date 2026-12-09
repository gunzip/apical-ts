import path from "node:path";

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
}

export interface NormalizedGeneratorOptions {
  extraProps?: ExtraPropsMode;
  formatOverrides: StringFormatOverride[];
}

const VALID_EXTRA_PROPS = new Set<ExtraPropsMode>(["strip", "loose", "strict"]);
const VALID_IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFilePathSource(source: string): boolean {
  return (
    source.startsWith("./") ||
    source.startsWith("../") ||
    path.isAbsolute(source)
  );
}

function inferImportName(importTarget: string): string {
  const exportSeparator = importTarget.lastIndexOf("#");
  const withoutExport =
    exportSeparator > -1 && exportSeparator < importTarget.length - 1
      ? importTarget.slice(0, exportSeparator)
      : importTarget;
  const baseName = path.basename(withoutExport);
  const extension = path.extname(baseName);
  const rawName = extension ? baseName.slice(0, -extension.length) : baseName;

  const parts = rawName
    .trim()
    .replace(/[^a-zA-Z0-9_$]/g, "_")
    .split(/[-_]+/)
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    throw new Error(
      `Unable to infer an export name from "${importTarget}". Append #<export> to specify it explicitly.`,
    );
  }

  let identifier = parts[0]!;
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]!;
    identifier += part.charAt(0).toUpperCase() + part.slice(1);
  }
  if (/^[0-9]/.test(identifier)) {
    identifier = `_${identifier}`;
  }
  return identifier.charAt(0).toUpperCase() + identifier.slice(1);
}

function parseOverrideMapping(
  rawFormat: string,
  mapping: string,
  baseDir: string,
): StringFormatOverride {
  const format = rawFormat.trim();
  if (!format) {
    throw new Error("Format override key must be a non-empty string.");
  }

  const trimmedMapping = mapping.trim();
  if (!trimmedMapping) {
    throw new Error(
      `Invalid formatOverride for "${format}": target must be a non-empty string.`,
    );
  }

  const exportSeparator = trimmedMapping.lastIndexOf("#");
  const hasExport = exportSeparator > -1;
  const explicitExport = hasExport
    ? trimmedMapping.slice(exportSeparator + 1).trim()
    : undefined;

  if (hasExport && !explicitExport) {
    throw new Error(
      `Invalid formatOverride "${mapping}" for "${format}": missing export name after "#".`,
    );
  }
  if (explicitExport && !VALID_IDENTIFIER.test(explicitExport)) {
    throw new Error(
      `Invalid export name "${explicitExport}" in formatOverride for "${format}".`,
    );
  }

  const rawSource = (
    hasExport ? trimmedMapping.slice(0, exportSeparator) : trimmedMapping
  ).trim();
  if (!rawSource) {
    throw new Error(
      `Invalid formatOverride "${mapping}" for "${format}": import source cannot be empty.`,
    );
  }

  const importName = explicitExport ?? inferImportName(trimmedMapping);
  const source: StringFormatOverrideImport = isFilePathSource(rawSource)
    ? { kind: "path", path: path.resolve(baseDir, rawSource) }
    : { kind: "module", specifier: rawSource };

  return { format, import: source, importName };
}

function normalizeOverrideEntry(
  entry: unknown,
  baseDir: string,
): StringFormatOverride {
  if (!isRecord(entry)) {
    throw new Error("Invalid formatOverrides entry: expected an object.");
  }

  const rawFormat = entry["format"];
  if (typeof rawFormat !== "string" || !rawFormat.trim()) {
    throw new Error(
      "Invalid formatOverrides entry: format must be a non-empty string.",
    );
  }
  const format = rawFormat.trim();

  const importName = entry["importName"];
  if (typeof importName !== "string" || !VALID_IDENTIFIER.test(importName)) {
    throw new Error(
      `Invalid importName "${String(importName)}" in formatOverrides for "${format}".`,
    );
  }

  const importSpec = entry["import"];
  if (!isRecord(importSpec)) {
    throw new Error(
      `Invalid import descriptor in formatOverrides for "${format}".`,
    );
  }

  const kind = importSpec["kind"];
  if (kind === "module") {
    const specifier = importSpec["specifier"];
    if (typeof specifier !== "string" || !specifier.trim()) {
      throw new Error(
        `Invalid module specifier in formatOverrides for "${format}".`,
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
      throw new Error(
        `Invalid import path in formatOverrides for "${format}".`,
      );
    }
    return {
      format,
      import: { kind: "path", path: path.resolve(baseDir, targetPath.trim()) },
      importName,
    };
  }

  throw new Error(
    `Invalid import kind "${String(kind)}" in formatOverrides for "${format}".`,
  );
}

/**
 * Validates and normalizes `@apical-ts/craft` generator options, resolving any
 * relative `formatOverrides` filesystem paths against `baseDir`.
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
      throw new Error(
        `Invalid extraProps "${String(options.extraProps)}": expected "strip", "loose", or "strict".`,
      );
    }
    extraProps = options.extraProps;
  }

  const rawOverrides = options?.formatOverrides;
  const overrides: StringFormatOverride[] = [];
  const seenFormats = new Set<string>();

  if (rawOverrides !== undefined) {
    if (Array.isArray(rawOverrides)) {
      for (const entry of rawOverrides) {
        const normalized = normalizeOverrideEntry(entry, baseDir);
        if (seenFormats.has(normalized.format)) {
          throw new Error(
            `Duplicate formatOverride for "${normalized.format}".`,
          );
        }
        seenFormats.add(normalized.format);
        overrides.push(normalized);
      }
    } else if (isRecord(rawOverrides)) {
      for (const [format, target] of Object.entries(rawOverrides)) {
        if (typeof target !== "string") {
          throw new Error(
            `Invalid formatOverride for "${format}": expected a string.`,
          );
        }
        const normalized = parseOverrideMapping(format, target, baseDir);
        if (seenFormats.has(normalized.format)) {
          throw new Error(
            `Duplicate formatOverride for "${normalized.format}".`,
          );
        }
        seenFormats.add(normalized.format);
        overrides.push(normalized);
      }
    } else {
      throw new Error(
        "Invalid formatOverrides: expected an object map or an array.",
      );
    }
  }

  overrides.sort((a, b) =>
    a.format < b.format ? -1 : a.format > b.format ? 1 : 0,
  );

  return {
    ...(extraProps !== undefined ? { extraProps } : {}),
    formatOverrides: overrides,
  };
}
