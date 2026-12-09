import path from "node:path";
import { describe, expect, it } from "vitest";

import { normalizeGeneratorOptions } from "../src/options.js";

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

  it("rejects invalid or duplicate formatOverrides", () => {
    expect(() =>
      normalizeGeneratorOptions({
        formatOverrides: { "tax-code": "./TaxCode.ts#123invalid" },
      }),
    ).toThrow(/Invalid export name/);

    expect(() =>
      normalizeGeneratorOptions({
        formatOverrides: { "": "./TaxCode.ts" },
      }),
    ).toThrow(/non-empty string/);

    expect(() =>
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
    ).toThrow(/Duplicate formatOverride/);
  });
});
