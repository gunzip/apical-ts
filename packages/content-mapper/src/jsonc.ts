/**
 * Minimal zero-dependency JSONC (JSON with comments and trailing commas) parser
 * and format-preserving property patcher for `tsconfig.json` manipulation.
 */

interface JsoncNodeBase {
  end: number;
  start: number;
}

interface JsoncObjectNode extends JsoncNodeBase {
  kind: "object";
  properties: JsoncPropertyNode[];
}

interface JsoncArrayNode extends JsoncNodeBase {
  elements: JsoncNode[];
  kind: "array";
}

interface JsoncPrimitiveNode extends JsoncNodeBase {
  kind: "primitive";
}

type JsoncNode = JsoncObjectNode | JsoncArrayNode | JsoncPrimitiveNode;

interface JsoncPropertyNode {
  key: string;
  keyEnd: number;
  keyStart: number;
  value: JsoncNode;
}

function skipStringEnd(text: string, startQuote: number): number {
  let i = startQuote + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return i + 1;
    }
    i += 1;
  }
  throw new SyntaxError(`Unterminated string literal at offset ${startQuote}`);
}

/**
 * Strips `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside string literals so standard `JSON.parse` can read JSONC.
 */
export function stripJsonc(text: string): string {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let withoutComments = "";
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (ch === '"') {
      const end = skipStringEnd(source, i);
      withoutComments += source.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const closeIndex = source.indexOf("*/", i + 2);
      if (closeIndex === -1) {
        throw new SyntaxError(`Unterminated block comment at offset ${i}`);
      }
      // Replace with a single space (and preserve line breaks) so adjacent tokens cannot merge.
      const commentBody = source.slice(i + 2, closeIndex);
      const newlines = commentBody.match(/\r?\n/g)?.join("") ?? "";
      withoutComments += newlines || " ";
      i = closeIndex + 2;
      continue;
    }
    withoutComments += ch;
    i += 1;
  }

  let output = "";
  i = 0;
  while (i < withoutComments.length) {
    const ch = withoutComments[i];
    if (ch === '"') {
      const end = skipStringEnd(withoutComments, i);
      output += withoutComments.slice(i, end);
      i = end;
      continue;
    }
    if (ch === ",") {
      let lookahead = i + 1;
      while (
        lookahead < withoutComments.length &&
        /\s/.test(withoutComments[lookahead] ?? "")
      ) {
        lookahead += 1;
      }
      const next = withoutComments[lookahead];
      if (next === "}" || next === "]") {
        i += 1;
        continue;
      }
    }
    output += ch;
    i += 1;
  }

  return output;
}

/** Parses JSONC (comments and trailing commas allowed) using `JSON.parse`. */
export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text));
}

/**
 * Detects the dominant indentation unit (`"\t"` or N spaces) in a JSON/JSONC
 * document, falling back to two spaces.
 */
export function detectIndent(text: string): string {
  const lines = text.split(/\r?\n/);
  let commentFallback: string | undefined;
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    const match = /^([ \t]+)/.exec(line);
    if (!match) {
      continue;
    }
    const whitespace = match[1];
    if (!whitespace) {
      continue;
    }
    const normalized = whitespace.startsWith("\t")
      ? "\t"
      : whitespace.length >= 2
        ? whitespace
        : undefined;
    if (!normalized) {
      continue;
    }
    if (
      line.trimStart().startsWith("//") ||
      line.trimStart().startsWith("/*")
    ) {
      commentFallback ??= normalized;
      continue;
    }
    return normalized;
  }
  return commentFallback ?? "  ";
}

class JsoncScanner {
  private pos: number;

  constructor(private readonly text: string) {
    this.pos = text.startsWith("\uFEFF") ? 1 : 0;
  }

  parseRoot(): JsoncNode {
    this.skipTrivia();
    const node = this.parseValue();
    this.skipTrivia();
    if (this.pos < this.text.length) {
      throw new SyntaxError(
        `Unexpected token "${this.text[this.pos]}" at offset ${this.pos}`,
      );
    }
    return node;
  }

  private skipTrivia(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        this.pos += 1;
        continue;
      }
      if (ch === "/" && this.text[this.pos + 1] === "/") {
        this.pos += 2;
        while (
          this.pos < this.text.length &&
          this.text[this.pos] !== "\n" &&
          this.text[this.pos] !== "\r"
        ) {
          this.pos += 1;
        }
        continue;
      }
      if (ch === "/" && this.text[this.pos + 1] === "*") {
        const closeIndex = this.text.indexOf("*/", this.pos + 2);
        if (closeIndex === -1) {
          throw new SyntaxError(
            `Unterminated block comment at offset ${this.pos}`,
          );
        }
        this.pos = closeIndex + 2;
        continue;
      }
      break;
    }
  }

  private parseValue(): JsoncNode {
    this.skipTrivia();
    if (this.pos >= this.text.length) {
      throw new SyntaxError("Unexpected end of JSONC input");
    }
    const ch = this.text[this.pos];
    if (ch === "{") {
      return this.parseObject();
    }
    if (ch === "[") {
      return this.parseArray();
    }
    if (ch === '"') {
      const start = this.pos;
      this.pos = skipStringEnd(this.text, start);
      return { end: this.pos, kind: "primitive", start };
    }
    if (ch === "-" || (ch !== undefined && ch >= "0" && ch <= "9")) {
      return this.parseNumber();
    }
    for (const literal of ["true", "false", "null"]) {
      if (this.text.startsWith(literal, this.pos)) {
        const start = this.pos;
        this.pos += literal.length;
        return { end: this.pos, kind: "primitive", start };
      }
    }
    throw new SyntaxError(`Unexpected token "${ch}" at offset ${this.pos}`);
  }

  private parseNumber(): JsoncPrimitiveNode {
    const start = this.pos;
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
      this.text.slice(start),
    );
    if (!match) {
      throw new SyntaxError(`Invalid number at offset ${start}`);
    }
    this.pos = start + match[0].length;
    return { end: this.pos, kind: "primitive", start };
  }

  private parseObject(): JsoncObjectNode {
    const start = this.pos;
    this.pos += 1; // '{'
    const properties: JsoncPropertyNode[] = [];

    while (true) {
      this.skipTrivia();
      if (this.pos >= this.text.length) {
        throw new SyntaxError(`Unterminated object starting at ${start}`);
      }
      if (this.text[this.pos] === "}") {
        this.pos += 1;
        return { end: this.pos, kind: "object", properties, start };
      }

      if (this.text[this.pos] !== '"') {
        throw new SyntaxError(
          `Expected property name string at offset ${this.pos}`,
        );
      }
      const keyStart = this.pos;
      const keyEnd = skipStringEnd(this.text, keyStart);
      this.pos = keyEnd;
      const key = JSON.parse(this.text.slice(keyStart, keyEnd)) as string;

      this.skipTrivia();
      if (this.text[this.pos] !== ":") {
        throw new SyntaxError(
          `Expected ":" after property "${key}" at offset ${this.pos}`,
        );
      }
      this.pos += 1;

      const value = this.parseValue();
      properties.push({ key, keyEnd, keyStart, value });

      this.skipTrivia();
      const after = this.text[this.pos];
      if (after === ",") {
        this.pos += 1;
        continue;
      }
      if (after === "}") {
        this.pos += 1;
        return { end: this.pos, kind: "object", properties, start };
      }
      throw new SyntaxError(
        `Expected "," or "}" in object at offset ${this.pos}`,
      );
    }
  }

  private parseArray(): JsoncArrayNode {
    const start = this.pos;
    this.pos += 1; // '['
    const elements: JsoncNode[] = [];

    while (true) {
      this.skipTrivia();
      if (this.pos >= this.text.length) {
        throw new SyntaxError(`Unterminated array starting at ${start}`);
      }
      if (this.text[this.pos] === "]") {
        this.pos += 1;
        return { elements, end: this.pos, kind: "array", start };
      }

      elements.push(this.parseValue());
      this.skipTrivia();
      const after = this.text[this.pos];
      if (after === ",") {
        this.pos += 1;
        continue;
      }
      if (after === "]") {
        this.pos += 1;
        return { elements, end: this.pos, kind: "array", start };
      }
      throw new SyntaxError(
        `Expected "," or "]" in array at offset ${this.pos}`,
      );
    }
  }
}

function lineIndentAt(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  let end = lineStart;
  while (end < text.length && (text[end] === " " || text[end] === "\t")) {
    end += 1;
  }
  return text.slice(lineStart, end);
}

function formatJsonValue(
  value: unknown,
  indentUnit: string,
  baseIndent: string,
  eol: string,
): string {
  const serialized = JSON.stringify(value, null, indentUnit);
  if (serialized === undefined) {
    throw new Error("Cannot serialize undefined value into JSONC");
  }
  const lines = serialized.split("\n");
  if (lines.length === 1) {
    return serialized;
  }
  return lines
    .map((line, index) => (index === 0 ? line : `${baseIndent}${line}`))
    .join(eol);
}

function buildNestedValue(keys: readonly string[], value: unknown): unknown {
  let result = value;
  for (let i = keys.length - 1; i >= 0; i -= 1) {
    const key = keys[i];
    if (key === undefined) {
      continue;
    }
    result = { [key]: result };
  }
  return result;
}

/** Finds a comma token immediately following `afterOffset` before `limit`. */
function findTrailingCommaOffset(
  text: string,
  afterOffset: number,
  limit: number,
): number | undefined {
  let i = afterOffset;
  while (i < limit) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < limit && text[i] !== "\n" && text[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const closeIndex = text.indexOf("*/", i + 2);
      if (closeIndex === -1 || closeIndex + 2 > limit) {
        return undefined;
      }
      i = closeIndex + 2;
      continue;
    }
    return ch === "," ? i : undefined;
  }
  return undefined;
}

function findLineBreakAfter(
  text: string,
  offset: number,
  limit: number,
): number | undefined {
  const idx = text.indexOf("\n", offset);
  if (idx === -1 || idx >= limit) {
    return undefined;
  }
  return idx + 1;
}

function insertPropertyInObject(
  text: string,
  obj: JsoncObjectNode,
  key: string,
  value: unknown,
): string {
  const indentUnit = detectIndent(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const objLineIndent = lineIndentAt(text, obj.start);
  const closingBrace = obj.end - 1;

  if (obj.properties.length === 0) {
    const propIndent = `${objLineIndent}${indentUnit}`;
    const formattedValue = formatJsonValue(value, indentUnit, propIndent, eol);
    const entry = `${propIndent}${JSON.stringify(key)}: ${formattedValue}`;
    const inner = text.slice(obj.start + 1, closingBrace);
    if (!inner.includes("\n")) {
      return `${text.slice(0, obj.start + 1)}${eol}${entry}${eol}${objLineIndent}${text.slice(closingBrace)}`;
    }
    const lastNewline = text.lastIndexOf("\n", closingBrace);
    const insertPos = lastNewline >= obj.start ? lastNewline + 1 : closingBrace;
    return `${text.slice(0, insertPos)}${entry}${eol}${text.slice(insertPos)}`;
  }

  const lastProp = obj.properties[obj.properties.length - 1]!;
  const objSpan = text.slice(obj.start, obj.end);
  const existingComma = findTrailingCommaOffset(
    text,
    lastProp.value.end,
    closingBrace,
  );

  if (!objSpan.includes("\n")) {
    const formattedValue = formatJsonValue(
      value,
      indentUnit,
      objLineIndent,
      eol,
    );
    const pair = `${JSON.stringify(key)}: ${formattedValue}`;
    if (existingComma !== undefined) {
      const afterComma = text.slice(existingComma + 1, closingBrace);
      return `${text.slice(0, existingComma + 1)} ${pair}${afterComma}${text.slice(closingBrace)}`;
    }
    return `${text.slice(0, lastProp.value.end)}, ${pair}${text.slice(lastProp.value.end)}`;
  }

  const propIndent =
    lineIndentAt(text, lastProp.keyStart) || `${objLineIndent}${indentUnit}`;
  const formattedValue = formatJsonValue(value, indentUnit, propIndent, eol);
  const entryLine = `${propIndent}${JSON.stringify(key)}: ${formattedValue}`;

  if (existingComma !== undefined) {
    const lineEnd = findLineBreakAfter(text, existingComma + 1, closingBrace);
    if (lineEnd !== undefined) {
      return `${text.slice(0, lineEnd)}${entryLine}${eol}${text.slice(lineEnd)}`;
    }
    const trailingSlice = text.slice(existingComma + 1, closingBrace);
    if (/^\s*$/.test(trailingSlice)) {
      return `${text.slice(0, existingComma + 1)}${eol}${entryLine}${eol}${objLineIndent}${text.slice(closingBrace)}`;
    }
    return `${text.slice(0, closingBrace)}${eol}${entryLine}${eol}${objLineIndent}${text.slice(closingBrace)}`;
  }

  // Insert the comma immediately after the value so any trailing `// comment` stays intact.
  const lineEnd = findLineBreakAfter(text, lastProp.value.end, closingBrace);
  if (lineEnd !== undefined) {
    return `${text.slice(0, lastProp.value.end)},${text.slice(lastProp.value.end, lineEnd)}${entryLine}${eol}${text.slice(lineEnd)}`;
  }

  const trailingSlice = text.slice(lastProp.value.end, closingBrace);
  if (/^\s*$/.test(trailingSlice)) {
    return `${text.slice(0, lastProp.value.end)},${eol}${entryLine}${eol}${objLineIndent}${text.slice(closingBrace)}`;
  }

  return `${text.slice(0, lastProp.value.end)},${text.slice(lastProp.value.end, closingBrace)}${eol}${entryLine}${eol}${objLineIndent}${text.slice(closingBrace)}`;
}

/**
 * Sets or inserts a property at `propertyPath` inside a JSONC document while
 * preserving existing comments, key ordering, indentation, and line endings.
 */
export function setJsoncProperty(
  text: string,
  propertyPath: readonly string[],
  value: unknown,
): string {
  if (propertyPath.length === 0) {
    throw new Error("propertyPath must contain at least one key");
  }

  const root = new JsoncScanner(text).parseRoot();
  if (root.kind !== "object") {
    throw new Error("Expected JSONC root value to be an object");
  }

  let current: JsoncObjectNode = root;
  const indentUnit = detectIndent(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";

  for (let i = 0; i < propertyPath.length; i += 1) {
    const key = propertyPath[i]!;
    let matchingProp: JsoncPropertyNode | undefined;
    for (const prop of current.properties) {
      if (prop.key === key) {
        matchingProp = prop;
      }
    }

    if (i === propertyPath.length - 1) {
      if (matchingProp) {
        const propIndent = lineIndentAt(text, matchingProp.keyStart);
        const formatted = formatJsonValue(value, indentUnit, propIndent, eol);
        return `${text.slice(0, matchingProp.value.start)}${formatted}${text.slice(matchingProp.value.end)}`;
      }
      return insertPropertyInObject(text, current, key, value);
    }

    if (!matchingProp) {
      const nestedValue = buildNestedValue(propertyPath.slice(i + 1), value);
      return insertPropertyInObject(text, current, key, nestedValue);
    }

    if (matchingProp.value.kind !== "object") {
      throw new Error(
        `Cannot set nested property "${propertyPath.join(".")}": "${key}" is not an object`,
      );
    }
    current = matchingProp.value;
  }

  return text;
}
