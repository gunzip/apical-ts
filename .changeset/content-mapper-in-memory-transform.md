---
"@apical-ts/core-utils": minor
"@apical-ts/craft": minor
"@apical-ts/content-mapper": minor
---

Support in-memory OpenAPI content in `parseOpenAPIDocument`, `generate`, and the
TypeScript 7.1 content mapper `transform` handler so editor edits refresh types
live without poisoning TypeScript's parse cache or requiring a TS Server
restart.
