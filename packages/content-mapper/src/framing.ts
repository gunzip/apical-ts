const HEADER_SEPARATOR = Buffer.from("\r\n\r\n");

export interface Frame {
  body: string;
  rest: Buffer;
}

/** Serializes one message with the Content-Length framing the protocol uses. */
export function encodeMessage(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

/**
 * Pops one framed message off the buffer, or returns undefined while the frame
 * is still incomplete.
 */
export function takeFrame(buffer: Buffer): Frame | undefined {
  let offset = 0;
  while (offset < buffer.length) {
    const headerEnd = buffer.indexOf(HEADER_SEPARATOR, offset);
    if (headerEnd === -1) {
      return undefined;
    }
    const header = buffer.subarray(offset, headerEnd).toString("ascii");
    const match = /(?:^|\r\n)content-length:\s*(\d+)/i.exec(header);
    const length = match?.[1] ? Number(match[1]) : Number.NaN;
    const bodyStart = headerEnd + HEADER_SEPARATOR.length;
    if (!Number.isFinite(length)) {
      offset = bodyStart;
      continue;
    }
    if (buffer.length < bodyStart + length) {
      return undefined;
    }
    return {
      body: buffer.subarray(bodyStart, bodyStart + length).toString("utf8"),
      rest: buffer.subarray(bodyStart + length),
    };
  }
  return undefined;
}
