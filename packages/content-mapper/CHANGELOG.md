# @apical-ts/content-mapper

## 0.3.0

### Minor Changes

- 6736d1a: Improve consumer setup experience with a shareable `tsconfig` preset
  (`@apical-ts/content-mapper/tsconfig`), an `apical-content-mapper` CLI (`init`
  and `doctor`) that detects project tooling and patches `tsconfig.json` /
  `.gitignore` / `package.json` safely, and automatic `tsconfig.json` option
  inheritance in `apicalOas()`, `apicalOasRollup()`, `registerHook()`, and
  `@apical-ts/content-mapper/register`.

## 0.2.0

### Minor Changes

- 31eba9b: Separate OpenAPI I/O (`fetchOpenAPIContent`) from pure synchronous
  parsing (`parseOpenAPIDocument(content, filePathOrUrl)`), unify `generate` via
  `inputContent` and `$RefParser.bundle(input, parsedOpenApi, ...)`, and forward
  `params.content` in the TypeScript 7.1 content mapper `transform` handler so
  editor edits refresh types live without poisoning TypeScript's parse cache or
  requiring a TS Server restart.

### Patch Changes

- Updated dependencies [31eba9b]
  - @apical-ts/craft@0.28.0

## 0.1.1

### Patch Changes

- Updated dependencies [47ac920]
  - @apical-ts/craft@0.27.0
