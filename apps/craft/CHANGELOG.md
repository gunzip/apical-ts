# @apical-ts/craft

## 0.28.0

### Minor Changes

- 31eba9b: Separate OpenAPI I/O (`fetchOpenAPIContent`) from pure synchronous parsing
  (`parseOpenAPIDocument(content, filePathOrUrl)`), unify `generate` via
  `inputContent` and `$RefParser.bundle(input, parsedOpenApi, ...)`, and forward
  `params.content` in the TypeScript 7.1 content mapper `transform` handler so
  editor edits refresh types live without poisoning TypeScript's parse cache or
  requiring a TS Server restart.

## 0.27.0

### Minor Changes

- 47ac920: Ship TypeScript declarations for the published package and tighten CI
  guards.
  - `dist` now contains `.d.mts` declarations, and `package.json` exposes
    `types`/`exports` for both the CLI entry point and the programmatic
    `@apical-ts/craft/generate` entry point.
  - `--extra-props` rejects unknown values at parse time instead of silently
    falling back to the default behaviour.

## 0.26.4

### Patch Changes

- 591a95a: Narrow `discriminator.mapping` members that lack an explicit
  `const`/`enum` on the discriminator property, so generated
  `z.discriminatedUnion` options no longer throw "Invalid discriminated union
  option" at runtime.

## 0.26.3

### Patch Changes

- 7cd7e87: Generate `z.null()` for explicit OpenAPI `type: "null"` schemas.

## 0.26.2

### Patch Changes

- f5824ac: Fix typecheck failures on specs with parameterized media types or
  case-colliding operation IDs

  Two generator bugs made the generated client/server fail `tsc` (TS2678 /
  TS2724 / TS1149):

  - Route request maps corrupted content-type keys containing `;` (e.g.
    `text/plain;charset=UTF-8` became `text/plain,charset=UTF-8`) when
    converting the type-shape map into an object literal via
    `replaceAll(";", ",")`. The request map keys no longer matched the client's
    content-type switch cases, so `case` expressions were not comparable to
    `keyof RequestMap`. The conversion now only rewrites statement-terminating
    semicolons (end of line), preserving semicolons inside quoted keys.
  - Operation IDs whose sanitized identifiers collide only by casing (e.g.
    `DeleteWebhook` vs `deleteWebhook`) produced function/file names that clash
    on case-insensitive filesystems and failed typechecking with TS1149. A new
    `renameSanitizationConflictingOperationIds` preprocess step renames the
    colliding operation IDs deterministically with a numeric suffix (mirroring
    the existing schema conflict handling), so client, server, routes, schemas
    and index barrels stay consistent. The step is a single linear pass over
    operations (O(n), plus a tiny per-collision-group sort), so it adds no
    meaningful cost even for very large specifications.

- 992e2a7: Use `tsrs` for generated typechecking, drop the chunked `tsc`
  fallback, and move to Node.js 24

  Generated packages now typecheck with
  [`tsrs`](https://github.com/oxc-project/tsrs) (`scripts.typecheck: "tsrs"`,
  `devDependencies.tsrs`) instead of invoking the native TypeScript compiler.
  `tsrs` checks the whole generated project in one pass without the
  out-of-memory failures that motivated the previous sharding, so the chunked
  typechecking mechanism (`typecheck.mjs` + `CHUNKED_BUILD_FILE_THRESHOLD`
  heuristic) is gone; stale `typecheck.mjs` files are removed on regeneration.

  This release also upgrades the toolchain to Node.js 24
  (`engines.node >= "24.0.0"`, `.node-version`, `@tsconfig/node24`, CI matrix)
  and drops `tsx` from the examples, which now execute TypeScript directly with
  `node`. Shared dependencies were refreshed in the workspace catalog (Zod
  `4.6.7`, `vitest`/`@vitest/coverage-v8` `5.0.5`, `vite` `8.3.5`, `@types/node`
  `24.19.2`) and `pnpm audit` findings dropped from 51 to 2 (one high, dev-only,
  pending an upstream `postman-collection` release; one low with no patched
  version available).

- 33fe1da: Upgrade Zod package to 4.6.0

## 0.26.1

### Patch Changes

- Switch generated packages from `@typescript/native-preview` (tsgo) to stable
  TypeScript (`tsc`) and upgrade the toolchain (pnpm 12, vite 8, vitest 5,
  TypeScript 7, zod 4.5)

## 0.26.0

### Minor Changes

- 594a604: Add support for typed headers in responses

## 0.25.0

### Minor Changes

- a654397: Generated `routes/`, `client/`, and `server/` outputs now use the
  Standard Schema validation contract instead of exposing Zod-specific parsing
  APIs.

  ## Breaking changes

  - Generated client parsing now validates through Standard Schema `validate()`
    semantics.
  - `response.parse()` is now **async** and must be awaited.
  - Generated client parse errors and generated server validation errors no
    longer expose `ZodError`; they now expose `StandardSchemaValidationError`
    with an `issues` array.
  - Generated shared request/response typing for route, client, and server
    surfaces now relies on `StandardSchemaV1.InferOutput` instead of `z.infer`.
  - Generated packages now include a shared `standard-schema.ts` helper and
    declare `@standard-schema/spec`.

  ## What did not change

  - Generated files under `schemas/` are still emitted as Zod schemas.
  - Existing Zod-based schemas generated by Craft continue to work because Zod
    v4 implements the Standard Schema contract.

  ## Migration

  1. Await manual parsing:

     ```ts
     const parsed = await response.parse();
     ```

  2. Replace `ZodError` handling with `issues` handling:

     ```ts
     if (!result.isValid && result.kind === "parse-error") {
       console.error(result.error.issues);
     }
     ```

  3. If you relied on generated `z.infer`-based request/response helper types,
     switch to the generated exported aliases or `StandardSchemaV1.InferOutput`.

  4. Regenerate your output so the new `standard-schema.ts` helper and
     `@standard-schema/spec` dependency are included.

## 0.24.3

### Patch Changes

- 0b253b7: Optimize generated types
- 20dc17e: Generate imports with TypeScript extension
- de4419f: Migrate from tsup to tsdown
- e0003c1: Refactor handling of exclusive unions with oneOf
- ee305ff: Optimize unions for wildcard statuses
- 3e8bdf1: Reduce structural type-check cost

## 0.24.2

### Patch Changes

- 58130e3: Fix default values on allOf

## 0.24.1

### Patch Changes

- c853dd9: Preserve defaults on $ref, anyOf, and oneOf generated schema

## 0.24.0

### Minor Changes

- 3bbfb0a: Add support for patternProperties and propertyNames
- 2b53eec: Support discriminator mapping

### Patch Changes

- 78e7035: Support regexes in patternProperties keys

## 0.23.1

### Patch Changes

- d6d3660: Upgrade Zod package

## 0.23.0

### Minor Changes

- 32695bd: Support resolution of $dynamicRefs

## 0.22.1

### Patch Changes

- Add homepage

## 0.22.0

### Minor Changes

- 1b8a744: Keep inherited auth headers in generated route params: optional on
  client operations and required on server handlers unless an operation-level
  security override replaces them.

## 0.21.2

### Patch Changes

- Update README.md

## 0.21.1

### Patch Changes

- 391ae05: Fallback to simple union when one of the member in oneOf is an array

## 0.21.0

### Minor Changes

- ddf410c: Support JSON Schema as input

## 0.20.2

### Patch Changes

- c6e45ce: Fix typo in output

## 0.20.0

### Minor Changes

- Added support for custom string formats via user provided zod schemas.

  Deduplication of generated security headers to eliminate TS2451 errors in
  clients with overlapping security schemes.

  Generation of z.unknown() fallback schemas for non-plain OpenAPI schemas,
  ensuring imports no longer point to missing files

  Fix for allOf with non-object members via z.intersection(), preventing .shape
  access on enums, unions, and intersections.

  Maintains distinct but colliding headers (e.g., X-Auth-Email and X_Auth_Email)
  and generates unique local variables.

  z.literal() always receives a valid argument; added handling for null, false,
  0, empty strings, and fallbacks for arrays/objects.

  Stabilization of discriminated unions with nullable() members: nullability is
  now hoisted externally or falls back to z.union() in mixed cases.

  Validation and normalization of default values based on schema type, fixing
  TypeScript mismatches for booleans, numbers, arrays, objects, and nullables.

## 0.19.0

### Minor Changes

- aa76151: Fix method name
- 43b094d: Use response status as primary discriminator improving developer
  experience.

## 0.18.0

### Minor Changes

- 59c77ea: Generate Typescript configuration file

## 0.17.0

### Minor Changes

- Fix edge cases when parsing OpenAPI

## 0.16.1

### Patch Changes

- 41cce07: Refactored code to remove unused exports
- 48f3218: Remove duplicated code and upgraded packages

## 0.16.0

### Minor Changes

- cdf09a9: Update packages

## 0.15.0

### Minor Changes

- dcf2928: Fix recursive handling in allOf
- 9749b97: Fix recursive typings

## 0.14.0

### Minor Changes

- Sanitize operationId

## 0.13.1

### Patch Changes

- b9d5b8f: Upgraded dependencies

## 0.13.0

### Minor Changes

- Improve server wrappers handling of wildcard statuses ie. 5XX, 4XX

## 0.12.0

### Minor Changes

- 81536ba: Add `--routes` CLI flag to generate only schemas and route metadata

  This new flag allows developers to generate type-safe schemas and route
  metadata without the full client or server implementations, enabling custom
  client/server implementations using preferred frameworks or tools.

## 0.11.2

### Patch Changes

- Fix NPM package publish action
- 9db49a8: Fix package generation for NPM registry

## 0.11.1

### Patch Changes

- Fix NPM package publishing
- 9db49a8: Fix package generation for NPM registry

## 0.11.0

### Minor Changes

- eb5d356: Refactor monorepo splitting packages

### Patch Changes

- Updated dependencies [eb5d356]
  - @apical-ts/client-generator@0.11.0
  - @apical-ts/server-generator@0.11.0
  - @apical-ts/route-generator@0.11.0
  - @apical-ts/core-utils@0.11.0

## 0.10.0

### Minor Changes

- 4cd88dc: Allow generated operation functions to be called without arguments
  when all parameters are optional. Generated clients now add zero-argument
  overloads and default parameter values for operations that have no required
  path parameters, body, or other required inputs.

## 0.9.0

### Minor Changes

- 0a04a4e: ## Breaking changes

  - The generated `GlobalConfig.headers` now only accepts the declared auth
    header keys. Supplying fewer keys or injecting arbitrary default headers now
    fails type-checking, so update your configuration factories to fill every
    generated key and push ad-hoc headers through `params.headers` instead of
    `config.headers`.
  - Optional parameters: `query`/`headers`/`path` properties only appear in
    client calls when the OpenAPI spec actually defined them.

  ## Migration guidance

  1. Regenerate your client/server and update any helper that builds
     `globalConfig` so it hydrates all generated auth headers (you can store
     credentials elsewhere and spread them in).
  2. Refactor call sites that invoked operations without arguments to pass an
     explicit params object, and update code that assumed
     `params.path/query/headers` were always present.
  3. Adjust server handlers to handle the new optional param sections (or
     destructure with defaults) before referencing them.

### Patch Changes

- b4cada3: Fix qs CVE

## 0.8.0

### Minor Changes

- 6bfdd81: Add support for readOnly and writeOnly qualifiers

## 0.7.3

### Patch Changes

- 591b920: Fix condition on nullable recursive objects

## 0.7.2

### Patch Changes

- 183b1fa: Mod generated zod imports to save some space when bundling

## 0.7.1

### Patch Changes

- 9bbcdcc: Fix wrong URLs concatenation

## 0.7.0

### Minor Changes

- def0286: Add command line flags to control additional properties handling in
  schema generation

## 0.6.0

### Minor Changes

- 36cfb82: BREAKING: Moved shema definitions for parameters in their own modules

## 0.5.1

### Patch Changes

- 7a5d15f: Fix oneOf typings

## 0.4.0

### Minor Changes

- 777b004: Improve path parameters and headers serialization in client generator

## 0.3.1

### Patch Changes

- 6609bf0: Fix generated server barrel file

## 0.3.0

### Minor Changes

- bfd5240: Advanced handling of query parameters

## 0.2.0

### Minor Changes

- 44649a0: BREAKING: Add support for range status code in OpenAPI specs (ie.
  4XX, 5XX)

## 0.1.1

### Patch Changes

- Add support for OpenAPI consts and mixed enums

## 0.1.0

### Minor Changes

- First stable minor release

## 0.0.44

### Patch Changes

- d9117a4: Refactor command line flags

## 0.0.43

### Patch Changes

- Fix missing response schema

## 0.0.42

### Patch Changes

- Fix collisions in schema names

## 0.0.41

### Patch Changes

- Fix reference to response components

## 0.0.40

### Patch Changes

- Fix reference to components responses

## 0.0.39

### Patch Changes

- Fix for reserved keywords

## 0.0.38

### Patch Changes

- Fix unsafe access in getResponseContentType

## 0.0.37

### Patch Changes

- Split imports in generated client operations in order to work with
  verbatimModuleSyntax

## 0.0.36

### Patch Changes

- Fix default response handling

## 0.0.35

### Patch Changes

- Fix mismatch between response / requests bodies

## 0.0.34

### Patch Changes

- Add support for requestBodies section

## 0.0.33

### Patch Changes

- Add support for response references

## 0.0.32

### Patch Changes

- Add support for circular references

## 0.0.31

### Patch Changes

- Added build task to generated package

## 0.0.30

### Patch Changes

- Refactor return type of client operations to handle multiple content types

## 0.0.29

### Patch Changes

- Fix typings for configureOperations

## 0.0.28

### Patch Changes

- Enable Zod validation by default

## 0.0.27

### Patch Changes

- Remove generated unreachable code

## 0.0.26

### Patch Changes

- Remove prettier formatting for performance reason
- Added support for default response

## 0.0.25

### Patch Changes

- Changed Node engine constraints

## 0.0.24

### Patch Changes

- Fix handling of forma data

## 0.0.23

### Patch Changes

- Point readme to documentation website

## 0.0.22

### Patch Changes

- Reorganized examples folder, now in its own package

## 0.0.21

### Patch Changes

- Renamed proprty of ApiResponse

## 0.0.20

### Patch Changes

- Added changesets
