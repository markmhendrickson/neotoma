import { describe, expect, it } from "vitest";
import { HttpTransport } from "../../packages/client/src/http.js";

const unavailableBody = {
  error_code: "READ_UNAVAILABLE",
  message: "The read could not be completed; the answer is unknown. Retry shortly.",
  details: { retry_after_seconds: 3 },
};

function unavailableFetch(): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(unavailableBody), {
      status: 503,
      headers: { "Content-Type": "application/json", "Retry-After": "3" },
    })) as typeof fetch;
}

describe("TypeScript client reads the server could not complete", () => {
  const transport = new HttpTransport({
    baseUrl: "http://localhost:9999",
    token: "test-token",
    fetch: unavailableFetch(),
  });

  it.each([
    ["retrieveEntities", () => transport.retrieveEntities({ entity_type: "note" })],
    ["retrieveEntitySnapshot", () => transport.retrieveEntitySnapshot({ entity_id: "ent_probe" })],
    ["listObservations", () => transport.listObservations({ entity_id: "ent_probe" })],
    [
      "retrieveRelatedEntities",
      () => transport.retrieveRelatedEntities({ entity_id: "ent_probe" }),
    ],
  ])(
    "%s throws with the 503 status and the READ_UNAVAILABLE body, never an empty result",
    async (_name, call) => {
      await expect(call()).rejects.toMatchObject({
        status: 503,
        body: { error_code: "READ_UNAVAILABLE", details: { retry_after_seconds: 3 } },
      });
    }
  );
});
