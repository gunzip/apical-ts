#!/usr/bin/env node
import { encodeMessage, takeFrame } from "./framing.js";
import { createProtocolHandler } from "./protocol.js";

function write(response: unknown): void {
  process.stdout.write(encodeMessage(response));
}

async function main(): Promise<void> {
  let exiting = false;
  const handler = createProtocolHandler({
    onExit: () => {
      exiting = true;
    },
  });
  let buffer: Buffer = Buffer.alloc(0);

  for await (const chunk of process.stdin) {
    buffer = Buffer.concat([buffer, chunk as Buffer]);
    let frame = takeFrame(buffer);
    while (frame) {
      buffer = frame.rest;
      // One message at a time: generation is the expensive part and a stable
      // cache directory between transforms keeps type checking fast.
      const response = await handler.handleMessage(frame.body);
      if (response) {
        write(response);
      }
      if (exiting) {
        process.stdin.pause();
        return;
      }
      frame = takeFrame(buffer);
    }
  }
}

await main();
