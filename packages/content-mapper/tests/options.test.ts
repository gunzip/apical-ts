import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertUrlSafeFormatOverridePaths,
  normalizeGeneratorOptions,
  OptionValidationError,
} from "../src/options.js";

describe("normalizeGeneratorOptions", () => {
  it("returns empty formatOverrides when omitted", () => {
    expect(normalizeGeneratorOptions()).toEqual({
      formatOverrides: [],
      includeRoutes: false,
      includeServer: false,
    });
  });

  it("accepts valid extraProps modes and rejects invalid ones", () => {
    expect(normalizeGeneratorOptions({ extraProps: "strip" })).toEqual({
      extraProps: "strip",
      formatOverrides: [],
      includeRoutes: false,
      includeServer: false,
    });
    expect(normalizeGeneratorOptions({ extraProps: "loose" })).toEqual({
      extraProps: "loose",
      formatOverrides: [],
      includeRoutes: false,
      includeServer: false,
    });
    expect(normalizeGeneratorOptions({ extraProps: "strict" })).toEqual({
      extraProps: "strict",
      formatOverrides: [],
      includeRoutes: false,
      includeServer: false,
    });

    expect(() =>
      normalizeGeneratorOptions({
        extraProps: "unknown" as "strip",
      }),
    ).toThrow(/Invalid extraProps/);
  });

  it("normalizes include flags and rejects non-boolean values", () => {
    const catchError = (fn: () => unknown): unknown => {
      try {
        return fn();
      } catch (error) {
        return error;
      }
    };

    const options = normalizeGeneratorOptions({
      includeRoutes: true,
      includeServer: true,
    });
    expect(options.includeRoutes).toBe(true);
    expect(options.includeServer).toBe(true);

    const invalidRoutesError = catchError(() =>
      normalizeGeneratorOptions({
        includeRoutes: "yes" as unknown as boolean,
      }),
    );
    expect(invalidRoutesError).toBeInstanceOf(OptionValidationError);
    expect((invalidRoutesError as OptionValidationError).path).toEqual([
      "includeRoutes",
    ]);

    const invalidServerError = catchError(() =>
      normalizeGeneratorOptions({
        includeServer: 1 as unknown as boolean,
      }),
    );
    expect(invalidServerError).toBeInstanceOf(OptionValidationError);
    expect((invalidServerError as OptionValidationError).path).toEqual([
      "includeServer",
    ]);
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

  it("supports Node #subpath imports with or without an explicit #export and Windows relative paths", () => {
    const normalized = normalizeGeneratorOptions(
      {
        formatOverrides: {
          "tax-code": "#tax-code",
          "vat-id": "#schemas/vat-id",
          iban: "#schemas/iban#CustomIban",
          "win-rel": ".\\TaxCode.ts",
        },
      },
      "/app",
    );

    expect(normalized.formatOverrides).toEqual([
      {
        format: "iban",
        import: { kind: "module", specifier: "#schemas/iban" },
        importName: "CustomIban",
      },
      {
        format: "tax-code",
        import: { kind: "module", specifier: "#tax-code" },
        importName: "TaxCode",
      },
      {
        format: "vat-id",
        import: { kind: "module", specifier: "#schemas/vat-id" },
        importName: "VatId",
      },
      {
        format: "win-rel",
        import: { kind: "path", path: path.resolve("/app", ".\\TaxCode.ts") },
        importName: "TaxCode",
      },
    ]);

    expect(() =>
      normalizeGeneratorOptions({ formatOverrides: { empty: "#" } }),
    ).toThrow(OptionValidationError);
  });

  it("validates URL-unsafe characters in the generated-relative override path", () => {
    const catchError = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    const schemaDir = "/tmp/cache/hash/schemas";
    const hashOverrides = normalizeGeneratorOptions(
      { formatOverrides: { TaxCode: "./src/Tax#Code.ts#TaxCode" } },
      "/app",
    );
    const hashError = catchError(() =>
      assertUrlSafeFormatOverridePaths(
        hashOverrides.formatOverrides,
        schemaDir,
      ),
    );
    expect(hashError).toBeInstanceOf(OptionValidationError);
    expect((hashError as OptionValidationError).message).toMatch(
      /Tax#Code\.ts/,
    );
    expect((hashError as OptionValidationError).message).toMatch(/URL|#/);
    expect((hashError as OptionValidationError).path).toEqual([
      "formatOverrides",
      "TaxCode",
    ]);

    const queryOverrides = normalizeGeneratorOptions(
      { formatOverrides: { TaxCode: "./src/TaxCode.ts?v=1#TaxCode" } },
      "/app",
    );
    const queryError = catchError(() =>
      assertUrlSafeFormatOverridePaths(
        queryOverrides.formatOverrides,
        schemaDir,
      ),
    );
    expect(queryError).toBeInstanceOf(OptionValidationError);
    expect((queryError as OptionValidationError).message).toMatch(
      /TaxCode\.ts\?v=1/,
    );

    const percentOverrides = normalizeGeneratorOptions(
      { formatOverrides: { TaxCode: "./src/Tax%20Code.ts#TaxCode" } },
      "/app",
    );
    const percentError = catchError(() =>
      assertUrlSafeFormatOverridePaths(
        percentOverrides.formatOverrides,
        schemaDir,
      ),
    );
    expect(percentError).toBeInstanceOf(OptionValidationError);
    expect((percentError as OptionValidationError).message).toMatch(
      /percent escape|%/,
    );

    const controlOverrides = normalizeGeneratorOptions(
      { formatOverrides: { TaxCode: "./src/Tax\u0000Code.ts#TaxCode" } },
      "/app",
    );
    const controlError = catchError(() =>
      assertUrlSafeFormatOverridePaths(
        controlOverrides.formatOverrides,
        schemaDir,
      ),
    );
    expect(controlError).toBeInstanceOf(OptionValidationError);
    expect((controlError as OptionValidationError).message).toMatch(
      /control character/,
    );
  });

  it("keeps module specifiers containing URL syntax working", () => {
    const normalized = normalizeGeneratorOptions(
      {
        formatOverrides: [
          {
            format: "tax-code",
            import: { kind: "module", specifier: "#tax/code" },
            importName: "TaxCode",
          },
          {
            format: "uuid",
            import: { kind: "module", specifier: "zod" },
            importName: "Uuid",
          },
        ],
      },
      "/app",
    );

    expect(
      normalized.formatOverrides.map((entry) => [entry.format, entry.import]),
    ).toEqual([
      ["tax-code", { kind: "module", specifier: "#tax/code" }],
      ["uuid", { kind: "module", specifier: "zod" }],
    ]);
  });

  it("ignores # in base directory names when checking override imports", () => {
    const baseDir = path.resolve("/project#dir");
    const normalized = normalizeGeneratorOptions(
      { formatOverrides: { TaxCode: "./src/TaxCode.ts" } },
      baseDir,
    );

    expect(normalized.formatOverrides[0]!.import).toEqual({
      kind: "path",
      path: path.resolve(baseDir, "./src/TaxCode.ts"),
    });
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
