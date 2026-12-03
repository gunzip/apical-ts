import * as petstore from "../petstore.yaml";
import type { Pet } from "../petstore.yaml";

const fakeFetch: typeof fetch = async () =>
  new Response(JSON.stringify({ id: 7, name: "Rex", photoUrls: ["a.png"] }), {
    headers: { "content-type": "application/json" },
    status: 200,
  });

const response = await petstore.getPetById(
  { headers: { api_key: "secret" }, path: { petId: 7n } },
  { ...petstore.globalConfig, fetch: fakeFetch },
);

if (!response.isValid) {
  throw new Error(`request failed: ${response.kind}`);
}
if (response.status !== "200") {
  throw new Error(`unexpected status: ${response.status}`);
}

const pet: Pet = response.parsed.data;
console.log("runtime ok:", pet.name, pet.id === 7n);
