# Importing an OpenAPI document from TypeScript

A two-operation Petstore served by
[`@apical-ts/content-mapper`](../../packages/content-mapper): the YAML is
imported directly, and `getPetById` / `getInventory` arrive already typed, with
zod validation at runtime.

```bash
pnpm install
pnpm --filter @apical-ts/example-content-mapper check        # tsc --runExternalCode
pnpm --filter @apical-ts/example-content-mapper demo         # Node loader + fake fetch
pnpm --filter @apical-ts/example-content-mapper bundle       # esbuild size table
pnpm --filter @apical-ts/example-content-mapper bundle:vite  # rollup/vite build
```

`src/app.ts` is the interesting file:

```ts
import { getPetById, type Pet } from "../petstore.yaml";

const res = await getPetById({
  path: { petId: 42n },
  headers: { api_key: "k" },
});
if (res.status === "200") {
  const pet: Pet = res.parsed.data;
}
```

The `@ts-expect-error` lines below it are the real assertion: a string `petId`,
a missing `api_key` header and a call to an operation the spec does not declare
all fail to compile, so the types come from the YAML and not from a hand-written
interface.

`src/runtime.ts` does the same call with a stubbed `fetch` and checks that the
zod schema rejects a payload without `id`, which is the generated validation
running, not a type.

Generation output lands in `.apical/` next to the spec. It is gitignored and
rebuilt on demand; delete it with `pnpm clean`.

Every command above starts by running the `mapper` script, which builds
`packages/content-mapper` together with its workspace dependencies
(`@apical-ts/craft` and its generators) in topological order. That means a fresh
checkout works without a separate build step, and you can edit any of those
sources and rerun.
