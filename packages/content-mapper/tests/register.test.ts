import { afterEach, describe, expect, it, vi } from "vitest";

const registerMocks = vi.hoisted(() => ({
  register: vi.fn(),
}));

vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  return {
    ...actual,
    register: registerMocks.register,
  };
});

import { registerHook } from "../src/index.js";

afterEach(() => {
  registerMocks.register.mockReset();
});

describe("registerHook", () => {
  it("registers the loader hook without options", () => {
    registerHook();

    expect(registerMocks.register).toHaveBeenCalledTimes(1);
    expect(registerMocks.register.mock.calls[0]?.[0]).toBe("./hook.js");
    expect(typeof registerMocks.register.mock.calls[0]?.[1]).toBe("string");
    expect(registerMocks.register.mock.calls[0]?.[2]).toBeUndefined();
  });

  it("registers the loader hook with generator options and process.cwd() baseDir", () => {
    registerHook({ extraProps: "strict", cacheDir: "./.cache/apical" });

    expect(registerMocks.register).toHaveBeenCalledTimes(1);
    expect(registerMocks.register.mock.calls[0]?.[0]).toBe("./hook.js");
    expect(registerMocks.register.mock.calls[0]?.[2]).toEqual({
      data: {
        baseDir: process.cwd(),
        cacheDir: "./.cache/apical",
        extraProps: "strict",
      },
    });
  });

  it("preserves an explicit baseDir when provided", () => {
    registerHook({
      baseDir: "/custom/project",
      formatOverrides: { "tax-code": "./TaxCode.ts#TaxCode" },
    });

    expect(registerMocks.register.mock.calls[0]?.[2]).toEqual({
      data: {
        baseDir: "/custom/project",
        formatOverrides: { "tax-code": "./TaxCode.ts#TaxCode" },
      },
    });
  });
});
