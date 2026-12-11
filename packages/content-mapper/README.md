# @apical-ts/content-mapper

Import an OpenAPI document straight into TypeScript and use the apical-ts client
without running code generation first. The `.yaml` import is resolved at type
check time (TypeScript 7.1 content mapper) and at build or run time (bundler
plugin and Node loader), and it exposes exactly what
[`@apical-ts/craft`](https://www.npmjs.com/package/@apical-ts/craft) generates:
typed operation functions, zod schemas and the inferred model types.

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

No generated folder to commit, no script to keep in sync with the spec. Edit the
YAML and the types follow.

## Requirements

- Node.js 24 or newer.
- TypeScript 7.1 or newer on the client side (`contentMappers` in
  `tsconfig.json` only exist from that version). The package declares
  `typescript >=7.1.1-rc` as an optional peer, because nothing imports it at
  runtime.
- `zod` v4 and `@standard-schema/spec`: the generated files import them, so they
  stay peer dependencies of your project.
- `@apical-ts/craft` is a regular dependency of this package; the mapper invokes
  its generator in-process.

## Setup

```bash
pnpm add @apical-ts/content-mapper zod @standard-schema/spec
pnpm add -D typescript@rc
```

### Option 1: Guided setup CLI (recommended)

Run the setup generator in your project root:

```bash
npx @apical-ts/content-mapper init
# or with pnpm:
pnpm exec apical-content-mapper init
```

`init` detects your package manager, bundler/test runner (`vite`, `vitest`,
`tsup`, `esbuild`, `rollup`, or Node), and solution-style `tsconfig.json`
`references`, then idempotently:

- patches `tsconfig.json` (extending `@apical-ts/content-mapper/tsconfig` by
  default, or writing explicit `contentMappers` when options are specified,
  preserving JSONC comments and other mappers),
- adds the cache folder (`.apical` by default) to `.gitignore`,
- ensures `package.json` `typecheck` scripts pass `--runExternalCode`, and
- prints install commands for any missing dependencies plus bundler snippets.

Useful flags: `--yes` (non-interactive), `--dry-run`, `--extra-props <mode>`,
`--include-routes`, `--include-server`, `--cache-dir <dir>`, `--no-extends`,
`--tsconfig <path>`.

### Option 2: Shareable tsconfig preset

For default options, extend the bundled preset in `tsconfig.json`:

```json
{
  "extends": "@apical-ts/content-mapper/tsconfig",
  "compilerOptions": {
    "module": "nodenext",
    "moduleResolution": "nodenext"
  }
}
```

Note: TypeScript replaces an inherited `contentMappers` array if a child
`tsconfig.json` defines its own `contentMappers`. If you need custom generator
`options` or additional content mappers, use Option 1 (`init --extra-props ...`)
or Option 3 below.

### Option 3: Manual `tsconfig.json`

Declare the mapper explicitly in `tsconfig.json`:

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

Then type check with the flag that lets TypeScript start the mapper process:

```bash
tsc --noEmit --runExternalCode
```

`allowImportingTsExtensions` is required in your `tsconfig.json` because the
generated code imports its own files with explicit `.ts` extensions.

### Verifying your setup (`doctor`)

Run `doctor` to diagnose Node, TypeScript, Zod, `tsconfig.json` (including
solution-style references and `.json` `TS18066` checks), `.gitignore`, and
`package.json` scripts:

```bash
npx @apical-ts/content-mapper doctor
```

## Configuring baseURL, auth and fetch

The module re-exports `globalConfig` from the generated client runtime. Override
`baseURL`, auth headers or `fetch` per call:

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

## Generator options

Configure `@apical-ts/content-mapper` options once in `tsconfig.json`
`contentMappers[].options`. Both the bundler plugins (`apicalOas()` /
`apicalOasRollup()`) and the Node loader (`@apical-ts/content-mapper/register` /
`registerHook()`) automatically read those options from the nearest
`tsconfig.json` (including `extends` chains and unambiguous solution-style
`references`), so type checking, bundling, and runtime execution share the same
cache hash out of the box:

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

- `extraProps`: `"strip"` (default), `"loose"`, or `"strict"` for generated
  object schemas.
- `formatOverrides`: maps OpenAPI string `format` names to custom Zod schema
  imports (`<module-or-path>[#<export>]`), or accepts `StringFormatOverride[]`.
  Relative paths resolve from the `tsconfig.json` directory (or `baseDir` /
  `process.cwd()` for bundler plugins and Node hooks).
- `cacheDir`: overrides the cache root per project (equivalent to
  `APICAL_CACHE_DIR`).
- `includeRoutes`: also re-exports the generated route metadata from the spec,
  under a `routes` namespace (default `false`).
- `includeServer`: also re-exports the generated server handlers from the spec,
  under a `server` namespace (default `false`).

### Exports and namespaces

By default the spec import is flat: the client operations, the schemas and
`globalConfig` share one namespace, exactly like the generated `client/index.ts`
does. The server and route indexes export wrapper functions and route metadata
beside their own `routes` object, so both are always re-exported under a
namespace instead of mixing their names with the flat ones:

```ts
import { getPetById } from "./petstore.yaml"; // flat, like the client

// With includeRoutes and includeServer enabled:
import { routes, server } from "./petstore.yaml";

const handler = server.getPetByIdWrapper; // handler type: server.getPetByIdHandler
const serverRoute = routes.getPetByIdServerRoute;
```

Both options are opt-in: they add files to every generation and to the cache
key, and they are only paid by the apps that ask for them. The namespace exports
are plain `export * as` re-exports, so bundlers drop them entirely when the
application does not import `routes` or `server`.

With those options in `tsconfig.json`, `apicalOas()`, `apicalOasRollup()`, and
`node --import @apical-ts/content-mapper/register` pick them up automatically.
You can still pass explicit options in JS/TS to override individual settings,
point to a specific config with `tsconfig: "./tsconfig.app.json"`, or opt out of
auto-loading with `tsconfig: false`:

```ts
import { registerHook } from "@apical-ts/content-mapper";

// Inherits tsconfig.json by default, overriding only extraProps:
registerHook({ extraProps: "loose" });

// Or point to a specific tsconfig / disable auto-loading:
registerHook({ tsconfig: "./tsconfig.app.json" });
registerHook({ tsconfig: false, extraProps: "strict" });

// Or with node:module directly via the exported ./hook subpath:
import { register } from "node:module";
register("@apical-ts/content-mapper/hook", import.meta.url, {
  data: { baseDir: process.cwd(), extraProps: "strict" },
});
```

## How it works

For every `.yaml` import TypeScript runs `dist/mapper.js` and asks for a module.
The mapper executes the real apical-ts pipeline into a cache directory beside a
project-local spec (`<specDir>/.apical/<hash>`) or under the project root for a
spec from outside the project (`<baseDir>/.apical/<hash>`), then answers with a
small virtual module:

```ts
// Generated by @apical-ts/content-mapper. Do not edit.
export * from "<cacheRoot>/<hash>/client/index.ts";
export * from "<cacheRoot>/<hash>/schemas/index.ts";
export * from "<cacheRoot>/<hash>/client/runtime.ts";
```

TypeScript then checks those files as ordinary modules. Operation signatures,
`bigint` coercion, required headers, discriminated response types and zod
inference all come from the generator, not from a second implementation.

The hash covers the spec content, any transitively referenced local `$ref` files
and the `@apical-ts/craft` version, so editing the spec, a `$ref` target or
upgrading the engine regenerates; the rest of the time the cached output is
reused and type checking stays fast. Generation writes into a staging directory
and publishes it atomically without disturbing concurrent processes, so an
interrupted or parallel run cannot leave a half-written cache behind. Older
cached revisions for the same spec are pruned automatically when a new revision
is published, leaving caches for other specs intact.

The default cache root depends on where the spec lives:

- A spec inside `baseDir` keeps its cache beside the spec, at
  `<specDir>/.apical`, so the generated imports stay next to their inputs.
- A spec outside `baseDir` (for example `/work/app` importing
  `/work/specs/api.yaml`) uses `<baseDir>/.apical` instead. Generated files
  import `zod` and `@standard-schema/spec`, which only resolve from the
  consuming project.
- A spec under `node_modules` also uses `<baseDir>/.apical`, because Node
  refuses to strip types for files under `node_modules`. When `baseDir` sits
  inside `node_modules` too, generation stops with an error naming `cacheDir`
  and `APICAL_CACHE_DIR` rather than writing a cache Node cannot load.

An explicit `cacheDir` or `APICAL_CACHE_DIR` always wins over these defaults.
Relative paths resolve from the `tsconfig.json` directory under `tsc`, or
`baseDir` / `process.cwd()` in bundlers and Node. Add `.apical` to your
`.gitignore`. If the spec directory is read only, point `APICAL_CACHE_DIR`
somewhere else, such as `./.cache/apical`, under a directory whose ancestor
chain does not contain `node_modules`.

Every line of the virtual module is a plain re-export on purpose. A pre-bound
object (`export default configureOperations(operations, globalConfig)`) reads
better but makes all operations and schemas reachable from module scope, which
defeats tree-shaking.

Specs split across files work: apical resolves relative `$ref`s while
generating, and the cache key tracks every local `$ref` file transitively.
Non-OpenAPI `.yaml` files (such as `$ref` fragments or app config files without
a top-level `openapi`/`swagger` version field) bypass generation: the bundlers
and Node loader leave them to downstream plugins/loaders, while the TypeScript
content mapper serves them as raw text so every `.yaml` under an `include` glob
keeps compiling without `TS2306`.

## Bundling

Types are half the job: nothing knows how to execute a `.yaml` import until
something resolves it to JavaScript. Three integrations ship with the package.

**Node** (scripts, tests, servers):

```bash
node --import @apical-ts/content-mapper/register ./src/app.ts
```

**esbuild and tsup**:

```js
import { apicalOas } from "@apical-ts/content-mapper/plugin";

await esbuild.build({
  entryPoints: ["src/app.ts"],
  bundle: true,
  plugins: [apicalOas()],
});
```

**Vite**:

```js
import { apicalOasRollup } from "@apical-ts/content-mapper/plugin";

export default defineConfig({ plugins: [apicalOasRollup()] });
```

**Rollup**:

The facade returned by `apicalOasRollup()` is plain ES module re-exports
(`export * from ...`), while the generated `<cacheDir>/<hash>/**/*.ts` files it
imports contain TypeScript interfaces and type-only imports. Rollup has no
TypeScript transform of its own, so a standalone Rollup build needs a transform
plugin covering those generated `.ts` files (as well as the `.yaml` spec ids if
another plugin expects TypeScript syntax there).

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
      // Keep `.yaml` mapped to `ts` if esbuild also processes spec ids.
      loaders: { ".yaml": "ts" },
    }),
  ],
};
```

`@rollup/plugin-typescript` is not a substitute: it compiles files it reads from
disk in its own `load` hook, so it never sees the virtual facade module.
`vite build` needs no extra configuration, because Vite transforms the
TypeScript files automatically.

**Vitest**:

```ts
// vitest.config.ts
import { apicalOasRollup } from "@apical-ts/content-mapper/plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({ plugins: [apicalOasRollup()] });
```

Both plugins run the same generator, so generation happens inside the build and
there is no separate step to remember. Rollup gets `moduleSideEffects: false`
from the plugin; esbuild reaches the same result through its own analysis.
Non-OpenAPI `.yaml`/`.yml` files are passed through untouched; plugins also
inherit `contentMappers[].options` from `tsconfig.json` by default, and accept
`{ include, exclude, cacheDir, extraProps, formatOverrides, includeRoutes, includeServer, tsconfig }`
options (e.g.
`apicalOasRollup({ include: /\.openapi\.ya?ml$/, extraProps: "strict" })`).

Measured on the example in this repository (one operation and two operations,
trimmed Petstore, zod kept external):

| bundle                                                 | minified | gzip    |
| ------------------------------------------------------ | -------- | ------- |
| both operations, zod external                          | 9.0 kB   | 2.8 kB  |
| one operation, zod external                            | 4.6 kB   | 1.7 kB  |
| one operation plus unused `server`/`routes` namespaces | 4.6 kB   | 1.7 kB  |
| one operation, zod bundled                             | 94.7 kB  | 27.6 kB |
| one operation, Vite build                              | 5.8 kB   | 2.0 kB  |

The last rows are the part worth planning for: asking for schemas means asking
for zod, which is 83 kB minified by itself. Runtime validation has a price, and
it is the same price whether the client was generated ahead of time or not.

## Limits

- Editor support needs TypeScript 7.1 with content mappers enabled and trusted
  workspace; `tsc` and the language service share the code path, but only `tsc`
  is covered by the tests here.
- TypeScript 7.1 `transform` passes the editor's current buffer (`content`), so
  unsaved edits to the entry spec refresh types live without restarting the TS
  server; external `$ref` files are still read from disk.
- Diagnostics inside generated code appear as "location is in virtual code with
  no corresponding location in the original file". There is no span mapping back
  to the YAML yet.
- The flat `export *` facade merges operations, schemas and client runtime
  exports into one module. When generated modules share an export name (for
  example a component schema named `GlobalConfig` colliding with
  `client/runtime.ts`), the colliding module is re-exported as a namespace
  (`export * as runtime from ...`, or `<name>Module` if taken) instead of
  failing with `TS2308`.
- `tsc --watch` watches the entry spec only (TypeScript's content-mapper
  protocol has no dependency list yet). esbuild, Rollup and Vite watch mode
  watch local `$ref` targets as well.
- Reader leases stay active for the lifetime of the process that loaded a
  revision, so during a long-lived `tsc --watch`, editor language service, or
  `vite dev` session, superseded cache revisions created in that session are
  kept until the process restarts and a later generation runs.
- Remote documents are not supported, neither as the imported module
  (`import { x } from "https://example.com/openapi.yaml"`, which TypeScript
  rejects before any mapper runs) nor as an `http(s)` `$ref` inside the spec,
  which apical's ref parser cannot fetch. Download the spec and its referenced
  files, then import the local path.
- JSON entry specs cannot be imported as `.json`: TypeScript 7.1 rejects `.json`
  (and compound extensions ending in `.json`) in `contentMappers[].extensions`
  with `TS18066`. Since JSON is valid YAML 1.2, create a symlink next to the
  JSON spec (`ln -s petstore.json petstore.yaml`) and import `./petstore.yaml`
  instead (on Windows, symlinks require Developer Mode and
  `git config core.symlinks true`).
- Webpack and Jest have no integration yet; Node, esbuild, tsup, Vite, Vitest
  and Rollup are covered.

## Development

```bash
pnpm --filter @apical-ts/content-mapper build
pnpm --filter @apical-ts/content-mapper test
pnpm --filter @apical-ts/example-content-mapper check   # types, with three @ts-expect-error assertions
pnpm --filter @apical-ts/example-content-mapper demo    # Node loader, fake fetch
pnpm --filter @apical-ts/example-content-mapper bundle  # esbuild sizes
```
