import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  normalizeGeneratorOptions,
  OptionValidationError,
} from "../src/options.js";

describe("normalizeGeneratorOptions", () => {
  it("returns empty formatOverrides when omitted", () => {
    expect(normalizeGeneratorOptions()).toEqual({ formatOverrides: [] });
  });

  it("accepts valid extraProps modes and rejects invalid ones", () => {
    expect(normalizeGeneratorOptions({ extraProps: "strip" })).toEqual({
      extraProps: "strip",
      formatOverrides: [],
    });
    expect(normalizeGeneratorOptions({ extraProps: "loose" })).toEqual({
      extraProps: "loose",
      formatOverrides: [],
    });
    expect(normalizeGeneratorOptions({ extraProps: "strict" })).toEqual({
      extraProps: "strict",
      formatOverrides: [],
    });

    expect(() =>
      normalizeGeneratorOptions({
        extraProps: "unknown" as "strip",
      }),
    ).toThrow(/Invalid extraProps/);
  });

  it("normalizes formatOverrides record entries and infers export names", () => {
    const normalized = normalizeGeneratorOptions(
      {
        formatOverrides: {
          "tax-code": "./src/tax-code.ts",
          uuid: "@acme/schemas#Uuid",
          "vat-id": "./src/VatId.ts#VatIdSchema",
        },
      },
      "/app",
    );

    expect(normalized.formatOverrides).toEqual([
      {
        format: "tax-code",
        import: {
          kind: "path",
          path: path.resolve("/app", "./src/tax-code.ts"),
        },
        importName: "TaxCode",
      },
      {
        format: "uuid",
        import: { kind: "module", specifier: "@acme/schemas" },
        importName: "Uuid",
      },
      {
        format: "vat-id",
        import: { kind: "path", path: path.resolve("/app", "./src/VatId.ts") },
        importName: "VatIdSchema",
      },
    ]);
  });

  it("infers import names with @apical-ts/craft's canonical sanitization", () => {
    const normalized = normalizeGeneratorOptions(
      {
        formatOverrides: {
          class: "./class.ts",
          tax: "./tax-code.ts",
          "numeric-path": "./123-tax-code.ts",
        },
      },
      "/app",
    );

    expect(
      normalized.formatOverrides.map((entry) => [
        entry.format,
        entry.importName,
      ]),
    ).toEqual([
      ["class", "ClassSchema"],
      ["numeric-path", "_123TaxCode"],
      ["tax", "TaxCode"],
    ]);
  });

  it("keeps explicit importName and #export overrides over inference", () => {
    const fromPath = normalizeGeneratorOptions(
      { formatOverrides: { class: "./class.ts#ClassOverride" } },
      "/app",
    );
    expect(fromPath.formatOverrides[0]!.importName).toBe("ClassOverride");

    const fromArray = normalizeGeneratorOptions({
      formatOverrides: [
        {
          format: "class",
          import: { kind: "path", path: "./class.ts" },
          importName: "ClassOverride",
        },
      ],
    });
    expect(fromArray.formatOverrides[0]!.importName).toBe("ClassOverride");
  });

  it("sorts formatOverrides deterministically regardless of key order", () => {
    const left = normalizeGeneratorOptions({
      formatOverrides: {
        b: "@acme/b#B",
        a: "@acme/a#A",
      },
    });
    const right = normalizeGeneratorOptions({
      formatOverrides: {
        a: "@acme/a#A",
        b: "@acme/b#B",
      },
    });

    expect(left).toEqual(right);
    expect(left.formatOverrides.map((entry) => entry.format)).toEqual([
      "a",
      "b",
    ]);
  });

  it("normalizes array formatOverrides and resolves relative paths", () => {
    const normalized = normalizeGeneratorOptions(
      {
        formatOverrides: [
          {
            format: "tax-code",
            import: { kind: "path", path: "./schemas/TaxCode.ts" },
            importName: "TaxCode",
          },
          {
            format: "iban",
            import: { kind: "module", specifier: "@acme/iban" },
            importName: "Iban",
          },
        ],
      },
      "/project",
    );

    expect(normalized.formatOverrides).toEqual([
      {
        format: "iban",
        import: { kind: "module", specifier: "@acme/iban" },
        importName: "Iban",
      },
      {
        format: "tax-code",
        import: {
          kind: "path",
          path: path.resolve("/project", "./schemas/TaxCode.ts"),
        },
        importName: "TaxCode",
      },
    ]);
  });

  it("rejects invalid or duplicate formatOverrides with diagnostic paths", () => {
    const catchError = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    const extraPropsError = catchError(() =>
      normalizeGeneratorOptions({ extraProps: "unknown" as "strip" }),
    );
    expect(extraPropsError).toBeInstanceOf(OptionValidationError);
    expect((extraPropsError as OptionValidationError).path).toEqual([
      "extraProps",
    ]);

    const exportNameError = catchError(() =>
      normalizeGeneratorOptions({
        formatOverrides: { "tax-code": "./TaxCode.ts#123invalid" },
      }),
    );
    expect(exportNameError).toBeInstanceOf(OptionValidationError);
    expect((exportNameError as OptionValidationError).message).toMatch(
      /Invalid export name/,
    );
    expect((exportNameError as OptionValidationError).path).toEqual([
      "formatOverrides",
      "tax-code",
    ]);

    const emptyKeyError = catchError(() =>
      normalizeGeneratorOptions({
        formatOverrides: { "": "./TaxCode.ts" },
      }),
    );
    expect(emptyKeyError).toBeInstanceOf(OptionValidationError);
    expect((emptyKeyError as OptionValidationError).message).toMatch(
      /non-empty string/,
    );
    expect((emptyKeyError as OptionValidationError).path).toEqual([
      "formatOverrides",
      "",
    ]);

    const duplicateArrayError = catchError(() =>
      normalizeGeneratorOptions({
        formatOverrides: [
          {
            format: "tax-code",
            import: { kind: "module", specifier: "@acme/a" },
            importName: "A",
          },
          {
            format: "tax-code",
            import: { kind: "module", specifier: "@acme/b" },
            importName: "B",
          },
        ],
      }),
    );
    expect(duplicateArrayError).toBeInstanceOf(OptionValidationError);
    expect((duplicateArrayError as OptionValidationError).message).toMatch(
      /Duplicate formatOverride/,
    );
    expect((duplicateArrayError as OptionValidationError).path).toEqual([
      "formatOverrides",
      1,
      "format",
    ]);

    const invalidArrayPathError = catchError(() =>
      normalizeGeneratorOptions({
        formatOverrides: [
          {
            format: "tax-code",
            import: { kind: "path", path: "   " },
            importName: "TaxCode",
          },
        ],
      }),
    );
    expect(invalidArrayPathError).toBeInstanceOf(OptionValidationError);
    expect((invalidArrayPathError as OptionValidationError).path).toEqual([
      "formatOverrides",
      0,
      "import",
      "path",
    ]);

    const invalidContainerError = catchError(() =>
      normalizeGeneratorOptions({
        formatOverrides: "bad" as unknown as Record<string, string>,
      }),
    );
    expect(invalidContainerError).toBeInstanceOf(OptionValidationError);
    expect((invalidContainerError as OptionValidationError).path).toEqual([
      "formatOverrides",
    ]);
  });
});
