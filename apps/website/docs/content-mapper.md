---
id: content-mapper
title: Importing a Spec Without Codegen
description:
  Use @apical-ts/content-mapper to import an OpenAPI document directly from
  TypeScript and get the generated apical-ts client without a code-generation
  step.
keywords:
  [
    content mapper,
    TypeScript 7.1,
    no codegen,
    OpenAPI import,
    yaml import,
    type resolver,
  ]
---

# Importing a Spec Without Codegen

`@apical-ts/content-mapper` turns an OpenAPI document into a TypeScript module.
You import the `.yaml` file and use the same operation functions, zod schemas
and inferred types that `@apical-ts/craft` would have written to disk.

```ts
import { getPetById, type Pet } from "./petstore.yaml";

const res = await getPetById({
  path: { petId: 42n },
  headers: { api_key: "secret" },
});

if (res.status === "200") {
  const pet: Pet = res.parsed.data;
}
```

Nothing is reimplemented: the mapper runs the real generator behind a TypeScript
7.1
[content mapper](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/)
and hands the compiler a small module that re-exports the generated files.

## Requirements

- TypeScript 7.1 or newer for type checking (`tsc --noEmit --runExternalCode`).
- `zod` v4 and `@standard-schema/spec` in the project, because the generated
  code imports them.

## Setup

```bash
pnpm add @apical-ts/content-mapper zod @standard-schema/spec
pnpm add -D typescript@rc
```

Run the setup CLI to configure `tsconfig.json`, `.gitignore`, and `typecheck`
scripts automatically:

```bash
npx @apical-ts/content-mapper init
```

Or extend the bundled `tsconfig` preset for default options:

```json
{
  "extends": "@apical-ts/content-mapper/tsconfig",
  "compilerOptions": {
    "module": "nodenext",
    "moduleResolution": "nodenext"
  }
}
```

For full manual control (or when combining multiple `contentMappers`), declare
the mapper explicitly in `tsconfig.json`:

```json
{
  "compilerOptions": {
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "allowImportingTsExtensions": true,
    "noEmit": true
  },
  "contentMappers": [
    {
      "package": "@apical-ts/content-mapper",
      "extensions": [".yaml", ".yml"]
    }
  ]
}
```

Use `npx @apical-ts/content-mapper doctor` at any time to verify Node,
dependencies, `tsconfig.json`, `.gitignore`, and `--runExternalCode` scripts.

Add `.apical` to `.gitignore`: generated output is cached beside a project-local
spec, under the project root for a spec from outside the project or from an
installed package (Node refuses to strip types inside `node_modules`), rebuilt
on demand, and older revisions for the same spec are pruned automatically.

## Configuring baseURL, auth and fetch

Override `baseURL`, auth headers or `fetch` per call by spreading the
re-exported `globalConfig`:

```ts
import { getPetById, globalConfig } from "./petstore.yaml";

const res = await getPetById(
  { path: { petId: 42n }, headers: { api_key: token } },
  {
    ...globalConfig,
    baseURL: "https://staging.example.com/api/v3",
    fetch: customFetch,
  },
);
```

## Running the result

Types are only half of it; something has to resolve the import at run time.

```bash
# Node
node --import @apical-ts/content-mapper/register ./src/app.ts
```

```js
// esbuild and tsup
import { apicalOas } from "@apical-ts/content-mapper/plugin";
await esbuild.build({
  entryPoints: ["src/app.ts"],
  bundle: true,
  plugins: [apicalOas()],
});
```

```js
// Vite and Vitest
import { apicalOasRollup } from "@apical-ts/content-mapper/plugin";
export default defineConfig({ plugins: [apicalOasRollup()] });
```

A standalone Rollup build needs a TypeScript transform as well: the facade is
plain ES module re-exports pointing to the generated `<cacheDir>/**/*.ts` files,
which contain TypeScript syntax. `vite build` handles that automatically.

```js
// rollup.config.js
import esbuild from "rollup-plugin-esbuild";
import { apicalOasRollup } from "@apical-ts/content-mapper/plugin";

export default {
  input: "src/main.ts",
  output: { dir: "dist", format: "esm" },
  plugins: [
    apicalOasRollup(),
    esbuild({
      include: ["src/**/*.ts", "**/*.yaml", "**/.apical/**/*.ts"],
      loaders: { ".yaml": "ts" },
    }),
  ],
};
```

The transform's `include` must cover `**/.apical/**/*.ts` (and `.yaml` spec ids
if esbuild also processes them). `@rollup/plugin-typescript` does not work here:
it compiles files it reads from disk in its own `load` hook, so it never sees
the virtual facade module.

The plugins mark the module side-effect free, so
`import * as api from "./petstore.yaml"` tree-shakes to the operations the
application actually calls.

The spec import is flat by default: client operations, schemas and
`globalConfig` come from the generated client. Generated server wrappers and
route metadata are opt-in through `includeServer` and `includeRoutes` and are
always re-exported under a `server` / `routes` namespace, so their helper names
(`<id>Wrapper`, route metadata, the `routes` objects) stay out of the flat
scope. Unused namespaces are plain `export * as` re-exports, so bundlers remove
them when the application never imports them.

## Generator options

Configure `extraProps` (`"strip"`, `"loose"`, or `"strict"`), `formatOverrides`,
`cacheDir`, `includeRoutes` and `includeServer` once in `tsconfig.json`
`contentMappers[].options`. `apicalOas()`, `apicalOasRollup()`,
`registerHook()`, and `node --import @apical-ts/content-mapper/register`
automatically inherit those options from the nearest `tsconfig.json` so type
checking, bundling, and Node execution share the same cache entry:

```json
{
  "contentMappers": [
    {
      "package": "@apical-ts/content-mapper",
      "extensions": [".yaml", ".yml"],
      "options": {
        "extraProps": "strict",
        "formatOverrides": {
          "tax-code": "./src/schemas/TaxCode.ts#TaxCode"
        }
      }
    }
  ]
}
```

You can still override individual options in code, point to a specific config
with `tsconfig: "./tsconfig.app.json"`, or opt out with `tsconfig: false`:

```js
apicalOasRollup({
  extraProps: "loose",
});
```

```ts
import { registerHook } from "@apical-ts/content-mapper";

registerHook({
  tsconfig: "./tsconfig.app.json",
});
```

The spec has to live on disk. A remote import
(`import ... from "https://example.com/openapi.yaml"`) is rejected by TypeScript
before the mapper is asked anything, and an `http(s)` `$ref` inside the spec
fails in apical's ref parser, which only reads files. Download the document, or
generate a local copy in CI, then import that path.

TypeScript 7.1 also rejects `.json` (and compound extensions ending in `.json`)
in `contentMappers[].extensions` (`TS18066`). If your spec is JSON, create a
symlink (`ln -s petstore.json petstore.yaml`) and import `./petstore.yaml`
instead: JSON is valid YAML 1.2, so both the mapper and `@apical-ts/craft` read
it as-is without duplicating the file (on Windows, symlinks require Developer
Mode and `git config core.symlinks true`).

## Trade-offs

Importing the spec is the whole point, so it cuts both ways: generation happens
during type checking and bundling, not once in a watched script. Keep it in mind
when the spec is large, since every operation and schema the import touches is
type checked and, if used, bundled together with zod.

The package README covers the details: cache location, `APICAL_CACHE_DIR`,
diagnostics inside generated code and the integrations that do not exist yet.
