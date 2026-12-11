import { describe, expect, it } from "vitest";

import {
  detectIndent,
  parseJsonc,
  setJsoncProperty,
  stripJsonc,
} from "../src/jsonc.js";

describe("stripJsonc & parseJsonc", () => {
  it("strips line comments, block comments, and trailing commas while preserving strings", () => {
    const input = `\uFEFF{
      // top comment
      "url": "https://example.com//keep/*this*/",
      "escaped": "quote \\" // inside string",
      /* multi-line
         block comment */
      "arr": [
        1,
        2, // trailing comma in array
      ],
      "nested": {
        "flag": true,
      },
    }`;

    expect(parseJsonc(input)).toEqual({
      arr: [1, 2],
      escaped: 'quote " // inside string',
      nested: { flag: true },
      url: "https://example.com//keep/*this*/",
    });
  });

  it("prevents adjacent tokens from merging when a block comment separates them", () => {
    expect(parseJsonc(`{"a":1/*sep*/, "b":true/*sep*/}`)).toEqual({
      a: 1,
      b: true,
    });
  });

  it("throws SyntaxError on unterminated strings or block comments", () => {
    expect(() => stripJsonc(`{"a": "unterminated`)).toThrow(SyntaxError);
    expect(() => stripJsonc(`{"a": 1 /* never closed`)).toThrow(SyntaxError);
  });
});

describe("detectIndent", () => {
  it("detects spaces, tabs, and defaults to two spaces", () => {
    expect(detectIndent('{\n    "a": 1\n}')).toBe("    ");
    expect(detectIndent('{\n\t"a": 1\n}')).toBe("\t");
    expect(detectIndent("{}")).toBe("  ");
    expect(detectIndent('{\n// comment\n  "a": 1\n}')).toBe("  ");
  });
});

describe("setJsoncProperty", () => {
  it("updates an existing property while keeping surrounding comments and trailing commas", () => {
    const input = `{
  // compiler settings
  "compilerOptions": {
    "strict": true,
    "allowImportingTsExtensions": false // must stay comment
  },
}`;

    const updated = setJsoncProperty(
      input,
      ["compilerOptions", "allowImportingTsExtensions"],
      true,
    );

    expect(updated).toBe(`{
  // compiler settings
  "compilerOptions": {
    "strict": true,
    "allowImportingTsExtensions": true // must stay comment
  },
}`);
    expect(parseJsonc(updated)).toEqual({
      compilerOptions: {
        allowImportingTsExtensions: true,
        strict: true,
      },
    });
  });

  it("inserts a new property and places comma before trailing inline comment", () => {
    const input = `{
  "compilerOptions": {
    "strict": true // keep inline comment
  }
}`;

    const updated = setJsoncProperty(
      input,
      ["compilerOptions", "allowImportingTsExtensions"],
      true,
    );

    expect(updated).toBe(`{
  "compilerOptions": {
    "strict": true, // keep inline comment
    "allowImportingTsExtensions": true
  }
}`);
  });

  it("inserts into an existing property that already has a trailing comma and inline comment", () => {
    const input = `{
  "compilerOptions": {
    "strict": true, // trailing comma already here
  }
}`;

    const updated = setJsoncProperty(
      input,
      ["compilerOptions", "noEmit"],
      true,
    );

    expect(updated).toBe(`{
  "compilerOptions": {
    "strict": true, // trailing comma already here
    "noEmit": true
  }
}`);
  });

  it("expands empty objects and creates missing intermediate objects", () => {
    const empty = `{}`;
    const withNested = setJsoncProperty(
      empty,
      ["compilerOptions", "allowImportingTsExtensions"],
      true,
    );
    expect(withNested).toBe(`{
  "compilerOptions": {
    "allowImportingTsExtensions": true
  }
}`);

    const withArray = setJsoncProperty(
      withNested,
      ["contentMappers"],
      [
        {
          extensions: [".yaml", ".yml"],
          package: "@apical-ts/content-mapper",
        },
      ],
    );
    expect(parseJsonc(withArray)).toEqual({
      compilerOptions: { allowImportingTsExtensions: true },
      contentMappers: [
        {
          extensions: [".yaml", ".yml"],
          package: "@apical-ts/content-mapper",
        },
      ],
    });
  });

  it("preserves tabs, CRLF line endings, and comments inside empty braces", () => {
    const input = "{\r\n\t// keep comment\r\n}";
    const updated = setJsoncProperty(
      input,
      ["extends"],
      "@apical-ts/content-mapper/tsconfig",
    );
    expect(updated).toBe(
      '{\r\n\t// keep comment\r\n\t"extends": "@apical-ts/content-mapper/tsconfig"\r\n}',
    );
  });

  it("handles single-line objects with and without trailing commas", () => {
    expect(setJsoncProperty('{"strict": true}', ["noEmit"], true)).toBe(
      '{"strict": true, "noEmit": true}',
    );
    expect(setJsoncProperty('{"strict": true, }', ["noEmit"], true)).toBe(
      '{"strict": true, "noEmit": true }',
    );
  });

  it("throws on empty path, non-object root, or non-object intermediate property", () => {
    expect(() => setJsoncProperty("{}", [], true)).toThrow();
    expect(() => setJsoncProperty("[]", ["a"], true)).toThrow();
    expect(() =>
      setJsoncProperty(
        '{"compilerOptions": null}',
        ["compilerOptions", "strict"],
        true,
      ),
    ).toThrow();
  });
});
