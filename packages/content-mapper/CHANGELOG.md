# @apical-ts/content-mapper

## 0.2.0

### Minor Changes

- 31eba9b: Separate OpenAPI I/O (`fetchOpenAPIContent`) from pure synchronous parsing
  (`parseOpenAPIDocument(content, filePathOrUrl)`), unify `generate` via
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
