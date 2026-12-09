/*
 * Intentionally duplicated from `@apical-ts/core-utils`, which is a private
 * workspace package. This keeps the published `@apical-ts/content-mapper`
 * free of private runtime dependencies. Keep the behaviour identical; the
 * parity test in `tests/identifier.test.ts` guards against drift.
 */

/** JavaScript/TypeScript reserved keywords that cannot be used as identifiers. */
const RESERVED_KEYWORDS = new Set([
  "abstract",
  "any",
  "as",
  "async",
  "await",
  "boolean",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "constructor",
  "continue",
  "debugger",
  "declare",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "get",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "is",
  "let",
  "module",
  "namespace",
  "never",
  "new",
  "null",
  "number",
  "object",
  "package",
  "private",
  "protected",
  "public",
  "readonly",
  "require",
  "return",
  "set",
  "static",
  "string",
  "super",
  "switch",
  "symbol",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "unique",
  "unknown",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

function isReservedKeyword(str: string): boolean {
  return RESERVED_KEYWORDS.has(str.toLowerCase());
}

/**
 * Sanitize a string to be a valid JavaScript/TypeScript identifier.
 *
 * Converts kebab-case, snake_case, and other invalid characters to camelCase.
 * Throws an error if the input cannot be sanitized to a valid identifier.
 */
export function sanitizeIdentifier(id: string): string {
  // Handle empty strings
  if (!id) {
    throw new Error("Cannot sanitize empty string to identifier");
  }

  // Remove leading/trailing whitespace
  const name = id.trim();

  // Handle empty strings after trimming
  if (!name) {
    throw new Error("Cannot sanitize whitespace-only string to identifier");
  }

  // Replace invalid characters with underscores first
  // Valid identifier chars: letters, digits, underscore, dollar sign
  let sanitized = name.replace(/[^a-zA-Z0-9_$]/g, "_");

  // Convert to camelCase: split on underscores/hyphens and capitalize each word after the first
  const parts = sanitized.split(/[-_]+/).filter((part) => part.length > 0);

  if (parts.length === 0) {
    throw new Error(
      `Cannot sanitize string '${name}' to identifier - no valid parts remaining`,
    );
  }

  sanitized = parts[0];

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part) {
      sanitized += part.charAt(0).toUpperCase() + part.slice(1);
    }
  }

  // Ensure it doesn't start with a number
  if (/^[0-9]/.test(sanitized)) {
    sanitized = "_" + sanitized;
  }

  // Ensure it's not empty after sanitization
  if (!sanitized) {
    throw new Error(
      `Cannot sanitize string '${name}' to identifier - result is empty`,
    );
  }

  // Handle JavaScript/TypeScript reserved keywords
  if (isReservedKeyword(sanitized)) {
    sanitized = sanitized + "Schema";
  }

  return sanitized;
}
