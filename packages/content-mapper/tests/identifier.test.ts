import { sanitizeIdentifier as upstreamSanitizeIdentifier } from "@apical-ts/core-utils";
import { describe, expect, it } from "vitest";

import { sanitizeIdentifier as localSanitizeIdentifier } from "../src/identifier.js";

const TRICKY_INPUTS = [
  "Pet",
  "tax_code",
  "tax-code",
  "2fa",
  "class",
  "delete",
  "enum",
  "default",
  "new",
  "user id",
  "user-id",
  "UserId",
  "",
  "a.b/c",
];

/** Records the returned identifier, or the thrown message, for parity checks. */
function outcome(sanitize: (input: string) => string, input: string): string {
  try {
    return sanitize(input);
  } catch (error) {
    return `throws: ${error instanceof Error ? error.message : String(error)}`;
  }
}

describe("sanitizeIdentifier", () => {
  it("matches the @apical-ts/core-utils implementation", () => {
    const local = (input: string) => outcome(localSanitizeIdentifier, input);
    const upstream = (input: string) =>
      outcome(upstreamSanitizeIdentifier, input);

    for (const input of TRICKY_INPUTS) {
      expect(local(input)).toBe(upstream(input));
    }
  });
});
