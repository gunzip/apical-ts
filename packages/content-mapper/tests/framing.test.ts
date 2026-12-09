import { describe, expect, it } from "vitest";

import { encodeMessage, takeFrame } from "../src/framing.js";

const frame = (body: string) =>
  Buffer.concat([
    Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`),
    Buffer.from(body),
  ]);

describe("encodeMessage", () => {
  it("round-trips a message through the framing", () => {
    const payload = { jsonrpc: "2.0", id: 7, result: { extension: ".ts" } };

    expect(takeFrame(encodeMessage(payload))?.body).toBe(
      JSON.stringify(payload),
    );
  });

  it("writes the byte length of the body", () => {
    const encoded = encodeMessage({ name: "caffè" }).toString("utf8");

    expect(encoded.startsWith("Content-Length: ")).toBe(true);
    expect(encoded).toContain(
      `${Buffer.byteLength('{"name":"caffè"}')}\r\n\r\n`,
    );
  });
});

describe("takeFrame", () => {
  it("reads a complete frame", () => {
    const result = takeFrame(
      frame('{"jsonrpc":"2.0","id":1,"method":"shutdown"}'),
    );

    expect(result?.body).toBe('{"jsonrpc":"2.0","id":1,"method":"shutdown"}');
    expect(result?.rest).toHaveLength(0);
  });

  it("waits for the rest of a partial frame", () => {
    const buffer = frame('{"jsonrpc":"2.0","id":1,"method":"shutdown"}');

    expect(takeFrame(buffer.subarray(0, 10))).toBeUndefined();
    expect(takeFrame(buffer.subarray(0, buffer.length - 5))).toBeUndefined();
  });

  it("keeps the following frame in the remainder", () => {
    const buffer = Buffer.concat([frame('{"id":1}'), frame('{"id":2}')]);
    const first = takeFrame(buffer);

    expect(first?.body).toBe('{"id":1}');
    expect(takeFrame(first!.rest)?.body).toBe('{"id":2}');
  });

  it("ignores a frame without a length header", () => {
    expect(takeFrame(Buffer.from("X-Nope: 1\r\n\r\n{}"))).toBeUndefined();
  });

  it("ignores header names that merely end in Content-Length", () => {
    expect(
      takeFrame(Buffer.from("X-Content-Length: 2\r\n\r\n{}")),
    ).toBeUndefined();

    expect(
      takeFrame(
        Buffer.from('X-Content-Length: 2\r\nContent-Length: 8\r\n\r\n{"id":3}'),
      )?.body,
    ).toBe('{"id":3}');

    const buffer = Buffer.concat([
      Buffer.from("X-Content-Length: 2\r\n\r\n"),
      frame('{"id":3}'),
    ]);
    expect(takeFrame(buffer)?.body).toBe('{"id":3}');
  });

  it("skips a malformed header without Content-Length and reads the next valid frame", () => {
    const buffer = Buffer.concat([
      Buffer.from("X-Nope: 1\r\n\r\n"),
      frame('{"id":2}'),
    ]);

    const result = takeFrame(buffer);

    expect(result?.body).toBe('{"id":2}');
    expect(result?.rest).toHaveLength(0);
  });

  it("counts bytes, not characters", () => {
    const body = '{"name":"caffè"}';
    const buffer = Buffer.concat([
      Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`),
    ]);

    expect(takeFrame(buffer)?.body).toBe(body);
  });
});
