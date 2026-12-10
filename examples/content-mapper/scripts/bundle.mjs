import path from "node:path";
import { gzipSync } from "node:zlib";

import { apicalOas } from "@apical-ts/content-mapper/plugin";
import * as esbuild from "esbuild";

const cases = {
  "all operations, zod external": {
    code: `export * as api from "./petstore.yaml";`,
    external: ["zod"],
  },
  "one operation + unused namespaces": {
    code: `export { getPetById } from "./petstore.yaml";`,
    external: ["zod"],
    options: { includeRoutes: true, includeServer: true },
  },
  "one operation, zod external": {
    code: `export { getPetById } from "./petstore.yaml";`,
    external: ["zod"],
  },
  "one operation, zod bundled": {
    code: `export { getPetById } from "./petstore.yaml";`,
    external: [],
  },
};

for (const [name, { code, external, options }] of Object.entries(cases)) {
  const result = await esbuild.build({
    bundle: true,
    external,
    format: "esm",
    minify: true,
    platform: "node",
    plugins: [apicalOas(options)],
    stdin: {
      contents: code,
      loader: "ts",
      resolveDir: path.resolve(import.meta.dirname, ".."),
    },
    write: false,
  });

  const output = result.outputFiles[0]?.contents ?? new Uint8Array();
  console.log(
    name.padEnd(30),
    `${(output.length / 1024).toFixed(1).padStart(6)} kB min`,
    `${(gzipSync(output).length / 1024).toFixed(1).padStart(5)} kB gzip`,
  );
}
