import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { logger } from "../../src/utils/logger.js";
import { stableSerialize } from "../../src/services/stable_serialize.js";

const fromMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/db.js", () => ({ db: { from: fromMock } }));

import {
  confirmStoreWriteComplete,
  readStoreRelationshipRefusals,
  storeWriteCompletionResponseFields,
} from "../../src/services/store_write_state.js";
import { storeRelationshipResponseFields } from "../../src/services/store_relationships.js";

describe("store relationship replay outcome", () => {
  const relationships = [{ relationship_type: "REFERS_TO", source_index: 0, target_index: 1 }];

  it("retains refusals in the existing completion marker", () => {
    const refusal = {
      relationship_index: 0,
      relationship_type: "REFERS_TO",
      code: "RELATIONSHIP_REFERENCE_UNRESOLVED",
      reason: "Synthetic unresolved index",
    };
    const recorded = readStoreRelationshipRefusals(
      {
        store_write: {
          state: "complete",
          relationships_refused: [refusal],
          relationships_request_hash: createHash("sha256")
            .update(stableSerialize(relationships))
            .digest("hex"),
        },
      },
      relationships
    );
    expect(
      storeRelationshipResponseFields(relationships, recorded ?? [], recorded !== undefined)
    ).toEqual({ relationships_refused: [refusal], complete: false });
  });

  it("fails closed when an older completion marker has no outcome", () => {
    const recorded = readStoreRelationshipRefusals(
      { store_write: { state: "complete" } },
      relationships
    );
    expect(
      storeRelationshipResponseFields(relationships, recorded ?? [], recorded !== undefined)
    ).toEqual({ relationships_refused: [], complete: false });
  });

  it("fails closed when the recorded request differs, even if its outcome was complete", () => {
    const recorded = readStoreRelationshipRefusals(
      {
        store_write: {
          state: "complete",
          relationships_refused: [],
          relationships_request_hash: createHash("sha256")
            .update(stableSerialize([]))
            .digest("hex"),
        },
      },
      relationships
    );
    expect(
      storeRelationshipResponseFields(relationships, recorded ?? [], recorded !== undefined)
    ).toEqual({ relationships_refused: [], complete: false });
  });
});

describe("storeWriteCompletionResponseFields", () => {
  it("is empty for a confirmed store", () => {
    expect(storeWriteCompletionResponseFields({ state: "complete" })).toEqual({});
  });

  it("carries the three fields for an unconfirmed store", () => {
    const fields = storeWriteCompletionResponseFields({ state: "unconfirmed", reason: "x" });
    expect(fields).toMatchObject({
      write_committed: true,
      store_write_completion: "unconfirmed",
    });
    expect(String(fields.store_write_completion_note)).toMatch(/optional replay/);
  });

  it("promises no replay for a store with an interpretation", () => {
    const note = String(
      storeWriteCompletionResponseFields(
        { state: "unconfirmed", reason: "x" },
        { hasInterpretation: true, hasIdempotencyKey: true }
      ).store_write_completion_note
    );
    expect(note).toMatch(/No replay is needed/);
    expect(note).not.toMatch(/optional replay/);
  });

  it("says no action is needed for a store without an idempotency key", () => {
    const note = String(
      storeWriteCompletionResponseFields(
        { state: "unconfirmed", reason: "x" },
        { hasInterpretation: false, hasIdempotencyKey: false }
      ).store_write_completion_note
    );
    expect(note).toMatch(/no action is needed/);
    expect(note).not.toMatch(/replay/);
  });
});

describe("confirmStoreWriteComplete", () => {
  beforeEach(() => fromMock.mockReset());

  it("returns unconfirmed, not a throw, when the marker step fails", async () => {
    const failing: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) failing[m] = () => failing;
    failing.maybeSingle = () => Promise.reject(new Error("db unavailable"));
    fromMock.mockReturnValue(failing);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      await expect(confirmStoreWriteComplete("src", "user")).resolves.toEqual({
        state: "unconfirmed",
        reason: "db unavailable",
      });
      // The log names the source and reason, and no idempotency key (it is never passed in).
      expect(String(warn.mock.calls[0][0])).toContain("source src");
    } finally {
      warn.mockRestore();
    }
  });

  it("returns complete when the marker is already recorded", async () => {
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) chain[m] = () => chain;
    chain.maybeSingle = async () => ({
      data: { provenance: { store_write: { state: "complete" } } },
      error: null,
    });
    fromMock.mockReturnValue(chain);
    await expect(confirmStoreWriteComplete("src", "user")).resolves.toEqual({
      state: "complete",
    });
  });
});
