---
"@apical-ts/core-utils": minor
"@apical-ts/craft": minor
"@apical-ts/content-mapper": minor
---

Separate OpenAPI I/O (`fetchOpenAPIContent`) from pure synchronous parsing
(`parseOpenAPIDocument(content, filePathOrUrl)`), unify `generate` via
`inputContent` and `$RefParser.bundle(input, parsedOpenApi, ...)`, and forward
`params.content` in the TypeScript 7.1 content mapper `transform` handler so
editor edits refresh types live without poisoning TypeScript's parse cache or
requiring a TS Server restart.
