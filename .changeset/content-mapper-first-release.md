---
"@apical-ts/content-mapper": minor
---

Add `@apical-ts/content-mapper`, which imports an OpenAPI document directly from
TypeScript with the TypeScript 7.1 content mapper API and exposes the generated
apical-ts client without a code-generation step.

- `dist/mapper.js` implements the stdio content-mapper protocol and runs the
  real `@apical-ts/craft` pipeline into `<specDir>/.apical/<hash>/`, keyed by
  spec content and engine version.
- `apicalOas()` (esbuild, tsup) and `apicalOasRollup()` (Vite, Rollup) resolve
  `.yaml` imports inside bundles; `@apical-ts/content-mapper/register` installs
  the Node loader for plain `node` runs.
