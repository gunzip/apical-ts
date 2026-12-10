import * as petstore from "../petstore.yaml";
import type { Pet } from "../petstore.yaml";

/**
 * The whole point of the mapper: `getPetById` is typed from the spec, and so
 * are `Pet` and the shapes of `path` and `headers`. No file in this repository
 * contains those types.
 */
export async function loadPet(petId: bigint): Promise<Pet | undefined> {
  const response = await petstore.getPetById({
    headers: { api_key: "secret" },
    path: { petId },
  });

  if (response.status === "200") {
    const pet: Pet = response.parsed.data;
    return pet;
  }
  return undefined;
}

export async function soldItems(): Promise<number | undefined> {
  const response = await petstore.getInventory({
    headers: { api_key: "secret" },
  });

  return response.status === "200" ? response.parsed.data.sold : undefined;
}

/* Compile-only assertions. The function is never called, so importing this
 * module executes nothing, but tsc still checks every line: mistakes in the
 * call site are errors here and not in a generated file nobody looks at. */
function assertTypeContract(): void {
  // @ts-expect-error petId is a bigint
  void petstore.getPetById({ headers: { api_key: "x" }, path: { petId: "7" } });

  // @ts-expect-error the api_key header is required
  void petstore.getPetById({ path: { petId: 7n } });

  // @ts-expect-error the spec does not define a deletePet operation
  void petstore.deletePet({ path: { petId: 7n } });
}

void assertTypeContract;
