# Neotoma Reducer Engine — Deterministic Snapshot Computation

## Scope

This document covers:

- Reducer architecture and patterns
- Merge strategies (last_write, highest_priority, most_specific, merge_array, merge_array_by_key)
- Determinism requirements
- Provenance tracking
- Testing patterns
  This document does NOT cover:
- Observation creation (see `docs/subsystems/observation_architecture.md`)
- Schema registry (see `docs/subsystems/schema_registry.md`)
- Database schema (see `docs/subsystems/schema.md`)
- User-facing merge policy configuration, "omit don't zero" semantics, and the LWW-default footgun (see `docs/subsystems/conflict_resolution.md`)

## 1. Reducer Overview

### 1.1 What is a Reducer?

A **reducer** is a pure function that computes an entity snapshot from multiple observations:

```
Reducer(observations[], schema, merge_policies) → EntitySnapshot
```

**Key Properties:**

- **Deterministic:** Same observations + same schema + same merge rules → same snapshot
- **Pure:** No side effects, no external dependencies
- **Idempotent:** Can be run multiple times with same result
- **Provenance-aware:** Tracks which observation contributed each field
- **Type-consistent:** Applies converters to ensure snapshot values match active schema types

### 1.2 Four-Layer Model Context

[Reducers](../vocabulary/canonical_terms.md#reducer) operate in the four-layer truth model:

```
Source → Interpretation → Observation → [Reducer] → Snapshot → Entity
```

- **[Source](../vocabulary/canonical_terms.md#source):** Raw content (files, structured JSON, URLs)
- **[Interpretation](../vocabulary/canonical_terms.md#interpretation):** Versioned AI extraction attempt
- **[Observation](../vocabulary/canonical_terms.md#observation):** Granular facts [extracted](../vocabulary/canonical_terms.md#extraction) from [source](../vocabulary/canonical_terms.md#source)
- **[Reducer](../vocabulary/canonical_terms.md#reducer):** Computes [entity snapshot](../vocabulary/canonical_terms.md#entity-snapshot) from [observations](../vocabulary/canonical_terms.md#observation)
- **[Snapshot](../vocabulary/canonical_terms.md#snapshot):** Current truth for [entity](../vocabulary/canonical_terms.md#entity)
- **[Entity](../vocabulary/canonical_terms.md#entity):** Logical thing in the world
  See [`docs/architecture/architectural_decisions.md`](../architecture/architectural_decisions.md) for complete architectural rationale.

## 2. Reducer Architecture

### 2.1 Reducer Execution Flow

```mermaid
%%{init: {'theme':'neutral'}}%%
flowchart TD
    Start[Observations for Entity] --> LoadSchema[Load Schema + Merge Policies]
    LoadSchema --> SortObs[Sort Observations<br/>by observed_at DESC]
    SortObs --> Loop[For Each Field]
    Loop --> GetPolicy[Get Merge Policy<br/>for Field]
    GetPolicy --> ApplyStrategy[Apply Merge Strategy]
    ApplyStrategy --> CheckType{Value Matches<br/>Schema Type?}
    CheckType -->|Yes| StoreValue[Store Value + Provenance]
    CheckType -->|No| ApplyConverter[Apply Converter<br/>from Schema]
    ApplyConverter --> StoreValue
    StoreValue --> NextField{More Fields?}
    NextField -->|Yes| Loop
    NextField -->|No| CreateSnapshot[Create Snapshot]
    CreateSnapshot --> StoreSnapshot[Store Snapshot]

    style Start fill:#e1f5ff
    style StoreSnapshot fill:#e6ffe6
    style ApplyStrategy fill:#fff4e6
    style ApplyConverter fill:#ffe6e6
```

### 2.2 Reducer Interface

```typescript
interface Reducer {
  computeSnapshot(entityId: string): Promise<EntitySnapshot>;
}
interface EntitySnapshot {
  entity_id: string;
  entity_type: string;
  schema_version: string;
  snapshot: Record<string, any>;
  provenance: Record<string, string>; // field → observation_id
  computed_at: Date;
  observation_count: number;
  last_observation_at: Date;
}
```

## 3. Merge Strategies

### 3.1 Last Write Wins

**Strategy:** Most recent observation wins, except that a correction beats every ordinary
write however recent (§3.6); among corrections the most recent wins.
**Use When:** Field values change over time, latest is most accurate.
**Example:**

```typescript
function lastWriteWins(
  field: string,
  observations: Observation[]
): { value: any; source_observation_id: string } {
  // Observations already sorted by observed_at DESC.
  // A correction outranks any ordinary write; among corrections the latest wins
  // by observed_at, then created_at, then id (§3.6).
  const corrections = observations.filter(isCorrectionObservation);
  const latest =
    corrections.length > 0
      ? [...corrections].sort(compareObservationRecencyThenId)[0]
      : observations[0];
  return {
    value: latest.fields[field],
    source_observation_id: latest.id,
  };
}
```

**Use Cases:**

- `amount_due` in invoices (latest invoice amount)
- `balance` in bank accounts (current balance)
- `status` in contracts (current status)

### 3.2 Highest Priority

**Strategy:** Observation with highest `source_priority` wins.
**Use When:** Some sources are more trusted than others.
**Example:**

```typescript
function highestPriority(
  field: string,
  observations: Observation[]
): { value: any; source_observation_id: string } {
  const sorted = observations.sort(
    (a, b) =>
      b.source_priority - a.source_priority ||
      observationSourceRank(a) - observationSourceRank(b) ||
      b.observed_at.getTime() - a.observed_at.getTime() ||
      b.created_at.getTime() - a.created_at.getTime() ||
      a.id.localeCompare(b.id)
  );
  return {
    value: sorted[0].fields[field],
    source_observation_id: sorted[0].id,
  };
}
```

A correction is the one exception to this ranking: it beats every other write to the field
whatever its `source_priority` or `observation_source` (§3.6). Same-priority scalar
corrections use that same order. A correction does not need
to invent priority `1001` to replace an earlier normal correction: two correction
observations at priority `1000` keep higher `observation_source` precedence, then
the later `observed_at`/`created_at` wins, with `id ASC` used only when both
timestamps are equal. Correction receipts should still be followed by independent
snapshot readback; a response status alone is not proof of the effective value.

This ordering applies to every field whose active built-in or custom schema
declares `highest_priority`, and to every same-priority observation on that
field; it is not limited to observations created by the correction tools. The
change does not alter `most_specific` fields. Deploying the reducer does not
rewrite existing snapshots in bulk. A later store or correction recomputes the
entity it touches, while untouched snapshots keep their prior projection until
they are explicitly recomputed. For a deliberate rollout, first call
`POST /recompute_snapshots_by_type` with `dry_run: true`, then recompute each
affected entity type and verify the returned counts and errors plus representative
snapshot values and provenance. To roll back, revert the reducer before further
bulk recomputation. If snapshots were already recomputed, recompute the affected
types again after the rollback to restore the prior projection. Observations are
immutable, so this changes which value is materialized without deleting source
history.

**Use Cases:**

- `vendor_name` in invoices (official documents > receipts)
- `merchant_name` in receipts (bank statements > receipts)
- `counterparty` in transactions (official records > notes)

### 3.3 Most Specific

**Strategy:** Observation with highest `specificity_score` wins. When the field has any
correction, only corrections compete (§3.6).
**Use When:** More specific observations are more accurate.
**Example:**

```typescript
function mostSpecific(
  field: string,
  observations: Observation[]
): { value: any; source_observation_id: string } {
  const sorted = observations.sort(
    (a, b) =>
      b.specificity_score - a.specificity_score || b.observed_at.getTime() - a.observed_at.getTime()
  );
  return {
    value: sorted[0].fields[field],
    source_observation_id: sorted[0].id,
  };
}
```

**Use Cases:**

- `counterparty` in transactions (explicit name > inferred)
- `location` in events (specific address > city name)
- `entity_name` in contacts (full name > nickname)

### 3.4 Merge Array

**Strategy:** Combine values into a deduplicated array, **from the observations carrying
the field at the maximum present `source_priority` only** (priority-gated union — see
"Priority gating for corrections" below).
**Use When:** Multiple same-priority values are all valid.
**Example:**

```typescript
function mergeArrays(
  field: string,
  observations: Observation[]
): { value: any[]; source_observation_id: string } {
  const values = new Set();
  const observationIds = [];

  // Priority gate (issue #1541): a strictly higher-priority write (notably a
  // correction, source_priority 1000) must fully REPLACE lower-priority arrays,
  // not union into them. Restrict the union to observations at the maximum
  // present source_priority. When all observations share one priority (the
  // common case) this is identical to a plain union-all.
  const maxPriority = observations.reduce(
    (max, obs) => (obs.source_priority > max ? obs.source_priority : max),
    Number.NEGATIVE_INFINITY
  );
  const topPriority = observations.filter((obs) => obs.source_priority === maxPriority);

  for (const obs of topPriority) {
    const value = obs.fields[field];
    // Skip observations that did not carry the field (undefined) and
    // null contributions (a null entry is not a meaningful array element).
    if (value !== undefined && value !== null) {
      values.add(value);
      observationIds.push(obs.id);
    }
  }

  return {
    value: Array.from(values),
    source_observation_id: observationIds.join(","), // top-priority sources only
  };
}
```

**Priority gating for corrections (issue #1541):** only observations carrying the field
at the **maximum present `source_priority`** participate in the union. Corrections are
created with `source_priority: 1000` (the highest tier), so a correction fully **replaces**
any lower-priority array contributions rather than unioning with them — consistent with the
rule that corrections "always win" (§3.6). Among non-correction writes the gate is
`source_priority`-based and applies to any higher-priority write (e.g. a sensor). A
correction is outside that comparison: it replaces every other array contribution
whatever its priority (§3.6). Two ordinary writes at the **same** top priority still union
with each other. Consequence: `source_observation_id` / `provenance[field]` lists only the
top-priority contributing observation IDs, not every observation that ever contributed an
element.

**Later correction replaces earlier correction (issue #2341):** every correction is written
at the same priority (1000), so the priority gate alone cannot let one correction supersede
another. When any observation is a correction (recognised by `isCorrectionObservation` in
`src/services/correction_identity.ts`: no source, no interpretation, no
`observation_source`, priority 1000, specificity 1.0), the **latest correction** — ordered
by `observed_at`, then `created_at`, then `id` — is the field's only contribution. A later
`correct` therefore sets the array to exactly its members, can remove members an earlier
correction added, and `[]` (or `null`) clears the field to `[]`. A request cannot forge a
correction: the shape needs a NULL `observation_source`, and every public writer stamps a
non-null one (`createObservation` defaults it to `unspecified`). Some routes do write a null
`source_id` and a caller-chosen priority (`POST /observations/create`), so the
`observation_source`, not the `source_id`, is the guard; an integration test sends
`source_priority: 1000` through that route and checks the stored row is not a correction.
The append-only log is unchanged: each correction is still its own observation, and
supersession happens in the reducer. `merge_array_by_key` is not affected; its keyed
reconciliation is what `patch_array_item` relies on, so corrections there combine by key.
Snapshots computed before this change keep the union until recomputed
(`POST /recompute_snapshots_by_type`, `dry_run` first).

> The gate is currently implicit in the `merge_array` strategy. A planned follow-up adds
> an explicit `merge_policy.priority_gate: "max" | "all"` knob (default `"max"`) so a
> schema author can opt a field back into accumulate-everything behavior; tracked in
> Neotoma issue `ent_a2ca479ed08abd2bb98a8708` (GitHub mirror pending).

**JSON-array-string recovery (issue #1595):** if an observation carries a JSON-array-shaped
_string_ for a `merge_array` field (e.g. `'["a","b"]'`) — which a transport/client can
produce by stringifying an array argument — the reducer parses it back into real elements
before the union, rather than adding the whole blob as one literal-string element. The same
recovery applies in `canonicalizeArray` (it parses such a string instead of dropping it to
`[]`). The shared heuristic lives in `src/services/recover_json_array_string.ts`. A genuine
non-JSON string (and any string that does not `JSON.parse` to an array) is left untouched as
a single literal element; real arrays are unaffected. The Neotoma server write path itself
preserves arrays — this is defensive tolerance of an upstream (client/transport)
serialization bug, not a server-side cause.

**Use Cases:**

- `aliases` for entities (all known names)
- `tags` for records (all tags from all sources)
- `categories` for transactions (all applicable categories)

**Null handling (conditional on priority):** `merge_array` never omits the snapshot key for
a null observation, but its effect depends on the null observation's `source_priority`
relative to the array contributions (see "Priority gating" above):

- **Null at the same or lower priority than array contributions:** the null is dropped by
  the priority gate and/or the inner null guard, and the strategy returns the accumulated
  union of the top-priority arrays. (A null entry is never a meaningful array element.)
- **Null at strictly higher priority than all array contributions** (e.g. a `field: null`
  correction at `source_priority: 1000`): the gate excludes every lower-priority array, the
  only remaining top-priority observation is the null one, which the inner guard skips — so
  the snapshot value is `[]` (empty array). This matches §4.3, which asserts `[]` for a null
  correction on an array-typed field.

In neither case is the snapshot key omitted; this remains the documented exception to the
general null-clear invariant that `last_write`, `highest_priority`, `most_specific`, and the
no-schema defaults path respect (they omit the key).

To clear a `merge_array` field to `[]`, the simplest path is now a **top-priority null
correction** (`correct(entity_id, type, field, null)`): the priority gate drops the
accumulated lower-priority arrays and the result is `[]`. The previous workarounds also
remain valid:

1. Submit a correction with `strategy: last_write` on the field, set the value to `null`,
   then restore `merge_array` if needed.
2. Remove and re-add the field via `update_schema_incremental` to drop all accumulated
   observation data.

### 3.5 Merge Array By Key

**Strategy:** Sibling of `merge_array` for structured collection fields whose items carry a
stable identity (e.g. `session_digest.tasks_claimed` rows keyed by `claim_id`). Same
priority-gating as `merge_array` (§3.4) — a strictly higher-priority write still fully
replaces lower-priority arrays — but within the top-priority tier, items reconcile by a
declared `key_field` instead of Set-union: the item with the latest `observed_at` (ties
broken by observation id, ascending) wins per key, and every distinct key present across
the top-priority observations survives.

**Use When:** The array is a keyed collection where concurrent writers legitimately touch
_different_ rows and must not silently clobber each other's disjoint rows — the failure
mode `merge_array`'s Set-union does not solve when two observations carry an updated
version of the _same_ logical row (Set-union treats them as two separate elements, not one
reconciled row).

**Configuration:**

```json
{
  "merge_policies": {
    "tasks_claimed": { "strategy": "merge_array_by_key", "key_field": "claim_id" }
  }
}
```

`key_field` is required; a policy declaring `merge_array_by_key` without it throws at
schema-registration time (`validateReducerConfig`). New keys are limited to portable JSON
scalars: strings, booleans, and finite numbers within the inclusive safe-integer range.
Historical rows with a missing, non-scalar, or unsafe-number key are carried through unkeyed
(not dropped), so malformed legacy data is preserved rather than silently lost; identical
unkeyed historical values are deduplicated by stable serialization. A single full-array
observation is capped at 10,000 items; callers should use `patch_array_item`, whose HTTP route
also uses the shared write-rate limiter, instead of repeatedly writing whole arrays.

**Relationship to `patch_array_item`:** the natural write surface for a `merge_array_by_key`
field is `patch_array_item` (MCP tool / `POST /patch_array_item` / `neotoma array-item
patch`), not a caller-side read-modify-full-array-write via `correct`. `patch_array_item`
loads the current array fresh, finds/replaces one item by key, and writes the reconciled
array as a single new observation inside one write transaction — closing the TOCTOU window a
caller-side read-modify-write leaves open. Concurrent `patch_array_item` calls against
_different_ keys both succeed under this reducer strategy; concurrent calls against the
_same_ key resolve by latest-`observed_at`-wins, or exactly one succeeds when both callers
present the same `expected_item_version` and the other receives a structured conflict. Pass
`expected_item_absent` for create-if-absent semantics; exactly one concurrent creator
succeeds. `item_version` is SHA-256 over UTF-8 stable serialization (sorted object keys,
order-preserving arrays, JSON scalar spellings), so callers can reproduce it portably. See
`docs/developer/mcp/instructions.md`
`[ENTITY & RELATIONSHIP LIFECYCLE]` and the `array_item_patch.ts` service for the full
contract. Originating ADR: `ent_4b41bb83a4faf4428a73bfc8` (Neotoma task entity) — the
`session_digest.tasks_claimed` lost-update reproduction this strategy exists to fix.

### 3.6 Corrections Win Until a Later Correction Replaces Them

**Rule.** When the current schema projects the field and its observation remains stored and associated with the entity, a correction is authoritative on its
field until a later correction for the same field replaces it. No other write displaces it, however recent its `observed_at` and
whatever its `source_priority` or `observation_source`, and whatever merge rule the field
declares. This holds on a `last_write` field (including every field of an auto-discovered
schema, where `last_write` is the default) exactly as on `highest_priority`,
`most_specific`, `merge_array` and `merge_array_by_key`. There is no exception for a write
at a higher priority: a store at `source_priority: 5000`, or at exactly 1000 with a source
kind that outranks a correction, loses to a correction. A correction to `null` holds too: a
later ordinary write does not revive the cleared field.

A deliberate authoritative override, if one is ever needed, is a feature of its own
(#2666, a child of the authority work in #2081), not a side effect of `source_priority`
ordering.

**`correct` is now a stronger capability.** When the current schema projects the field and its observation remains stored and associated with the entity, a
correction can no longer be displaced by any later non-correction write, at any priority. That is the point, and it also means a field
that has been corrected changes only through a later `correct`: importers and sync
pipelines that `store` into it are not projected, and the store response does not say so
(a `store_warnings` signal for a held field belongs with the contested-fields work, #951).
Corrections also cover system bookkeeping fields written through `createCorrection` (for
example peer sync watermarks and `sync_conflict`), not only human intent.

**What counts as a correction.** The observation `createCorrection` writes (`correct`,
`correct_transaction`, `patch_array_item`, `/correct`): no source document,
no interpretation run, no `observation_source`, `source_priority` 1000, `specificity_score`
1.0. This is the shape shown in [observation architecture §2.2](observation_architecture.md).
The reducer recognises it from those columns (`isCorrectionObservation` in
`src/services/correction_identity.ts`), and `createCorrection` has written that shape since
it was introduced, so corrections already in the log qualify and no migration or backfill is
needed. A caller cannot forge one through the public write paths: `store`,
`store_structured` and the other writers always stamp a non-null `observation_source` (the
default is `unspecified`), so an observation sent with `source_priority: 1000` is still an
ordinary write. An integration test pins both halves against real rows.

**How each strategy applies it.**

| Strategy                            | Effect                                                                                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `last_write`                        | Only corrections compete. The latest wins by `observed_at`, then `created_at`, then `id`.                                                                                                 |
| `most_specific`                     | Only corrections compete; the strategy's own ordering then picks among them.                                                                                                              |
| `highest_priority`                  | Only corrections compete; the strategy's own ordering (§3.2) then picks the later of two corrections. A write at any priority loses to a correction.                                      |
| `merge_array` | Only corrections contribute, and the latest correction alone sets the array (#2341). |
| `merge_array_by_key` | Only corrections contribute. Corrections combine by key, which `patch_array_item` relies on. |

**Determinism.** Whether an observation is a correction depends only on its own stored
columns, never on its position in the input, its arrival order, or the clock. Narrowing a
field's candidates to its corrections is therefore the same for every ordering of the same
observation set, and what is left is ordered by a deterministic total order, so the same
observations reduce to the same snapshot and the same provenance in any order. For
`last_write` and `highest_priority` that order is `observed_at`, then `created_at`, then
`id` (ids are unique). `most_specific` ends at `observed_at` and then keeps the
reducer's input order (`observed_at`, `id`), so two same-millisecond corrections on a
`most_specific` field resolve by `id`, not `created_at`; still deterministic. `created_at`
is stored data, written once when the row is accepted, not read from a clock during
reduction. The unit suite reduces every permutation of a mixed
set of corrections and ordinary writes and requires one identical result.

**Compatibility and recompute.** Observations are not rewritten and no column is added. A
stored snapshot changes only where another write had displaced a correction: an ordinary
write that landed after it on a `last_write` or `most_specific` field, or a write above
priority 1000 (or at 1000 with an outranking source kind) on a `highest_priority` or array
field. The only in-tree writer that stored field data in the second group was
`resolve_sync_conflict` with `prefer_remote`, which stored at priority 1000 with source kind
`human` and now applies the differing declared fields as one atomic correction transaction
instead (so an explicit remote preference still wins, by recency; it reports array fields that
already hold a correction and undeclared fields as withheld, since a correction would not make
the remote value land there). When no local entity exists it still ingests the remote snapshot
as a normal write, with no correction in the way. Other in-tree writers store field data below 1000, so
the second group is expected to flip little; external callers can store at any priority
and are covered by the recompute check below. Snapshots that did flip keep their old value
until recomputed; the next store, correction or other write to the entity recomputes it,
and an explicit recompute does the rest. For a deliberate rollout, call
`POST /recompute_snapshots_by_type` with `dry_run: true` per entity type, then without it,
and verify the returned counts and errors plus representative values and provenance. To roll
back, revert the reducer before further bulk recomputation, then recompute the affected
types again.

One historical case to check before recomputing. Before v0.6.0 the store path did not
default `observation_source`, so a row written then through `/observations/create` at
exactly `source_priority: 1000` with no source and no interpretation has the same shape as
a correction and is now read as one. Such rows are expected to be rare. To find them, list
observations with `source_priority = 1000`, `specificity_score = 1`, null `source_id`,
null `interpretation_id` and null `observation_source` that predate v0.6.0, and review
any field they would now pin. The `dry_run` recompute lists the entities whose snapshots
would be rewritten, which is the set to compare.

## 4. Merge Policy Configuration

### 4.1 Schema Registry Configuration

Merge policies are configured per field in the schema registry:

```typescript
interface MergePolicy {
  strategy:
    | "last_write"
    | "highest_priority"
    | "most_specific"
    | "merge_array"
    | "merge_array_by_key";
  tie_breaker?: "observed_at" | "source_priority";
  /** Required when strategy is 'merge_array_by_key'. Field on each array item
   * that identifies it across observations (e.g. 'claim_id'). */
  key_field?: string;
}
```

**Example Schema Registry Entry:**

```json
{
  "entity_type": "invoice",
  "schema_version": "1.0",
  "schema_definition": {
    "vendor_name": { "type": "string" },
    "amount_due": { "type": "number" },
    "status": { "type": "string" }
  },
  "reducer_config": {
    "merge_policies": {
      "vendor_name": { "strategy": "highest_priority" },
      "amount_due": { "strategy": "last_write" },
      "status": { "strategy": "last_write" }
    }
  }
}
```

### 4.2 Default Merge Policy

If no merge policy specified for a field, default to `last_write`.

### 4.3 Null vs Undefined Field Semantics

Reducer-wide rule, applied uniformly across all entity types and merge strategies:

- **`undefined` (or a missing key) on `obs.fields`** means the observation did not carry that field. The reducer treats the field as absent and the observation does not participate in merge ordering for that field.
- **`null` on `obs.fields`** means the observation explicitly cleared the field. The null value participates in merge ordering exactly like any other value and, when it wins under the active strategy, clears the field from the snapshot (the snapshot key is omitted; `provenance[field]` is also omitted).

This is a reducer-level invariant, not a per-type declaration. Schemas MUST NOT declare per-type "treat null as absent" overrides; if a type needs that behavior, model it explicitly with a distinct field value (e.g. a sentinel) rather than overloading null.

`merge_array` is the documented exception: array merge filters null entries from contributed arrays (a null entry is not a meaningful array element). A correction that sends `field: null` for an array-typed field does NOT omit the snapshot key — instead `merge_array` writes `[]` (empty array) to the snapshot; only null _inside_ an array contribution is dropped.

## 5. Determinism Requirements

### 5.1 Deterministic Execution

Reducers MUST be deterministic:

- Same observations → same snapshot
- Same merge policies → same result
- Order-independent (observations sorted deterministically)
  **Test Pattern:**

```typescript
test("reducer is deterministic", async () => {
  const observations = [obs1, obs2, obs3];
  const snapshot1 = await reducer.computeSnapshot(entityId);

  // Recompute with same observations
  const snapshot2 = await reducer.computeSnapshot(entityId);

  expect(snapshot1.snapshot).toEqual(snapshot2.snapshot);
  expect(snapshot1.provenance).toEqual(snapshot2.provenance);
});
```

### 5.2 Observation Ordering

Observations are sorted deterministically:

1. Primary: `observed_at DESC` (most recent first)
2. Secondary: `id ASC` (stable tie-breaker)
   **Sorting Function:**

```typescript
function sortObservations(observations: Observation[]): Observation[] {
  return observations.sort((a, b) => {
    const timeDiff = b.observed_at.getTime() - a.observed_at.getTime();
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}
```

This order is exported from `src/reducers/observation_reducer.ts` as `compareObservationsByReducerOrder` (and `sortObservationsInReducerOrder`), and the reducer's own sort calls it. Code that needs to agree with the reducer about which observation is first (the current winner of an entity) must use the exported comparator rather than copying the ordering. It is distinct from the module-private recency comparator used for deletion handling, which also consults `created_at`.

## 6. Type Conversion During Snapshot Computation

### 6.1 Converter Application

The reducer applies converters from the active schema during snapshot computation to ensure snapshot values always conform to the schema's type definitions, even when observations contain values from older schema versions.

**Process:**

1. Apply merge strategy to select value from observations
2. Check if value matches active schema's field type
3. If type matches → use value as-is
4. If type doesn't match → apply converters from schema
5. Store converted value in snapshot

**Example:**

```typescript
// Schema 1.0.0: amount_due is string
// Schema 2.0.0: amount_due is number with string_to_number converter

// Observation from schema 1.0.0
{
  schema_version: "1.0.0",
  fields: { amount_due: "1000.00" }  // String
}

// Snapshot computed with schema 2.0.0
{
  schema_version: "2.0.0",
  snapshot: { amount_due: 1000.0 }  // Converted to number
}
```

### 6.2 Determinism with Converters

Converters are deterministic functions, so applying them during snapshot computation maintains determinism:

- Same observations + same schema + same converters → same snapshot
- Converter functions are pure (no side effects)
- Conversion results are deterministic (same input → same output)

### 6.3 Converter Application Order

1. **Merge strategy first**: Select value from observations using merge policy
2. **Type check second**: Verify value matches schema type
3. **Converter application third**: Apply converters if type doesn't match
4. **Store result**: Use converted value (or original if already correct type)

**Note**: Converters are also applied during observation creation (field validation), but are applied again during snapshot computation to handle cases where:

- Old observations have old types
- Schema changed after observation creation
- Multiple observations with different types need reconciliation

## 7. Provenance Tracking

### 6.1 Provenance Structure

Snapshots include provenance mapping:

```typescript
interface Provenance {
  [field: string]: string; // field → observation_id
}
```

**Example:**

```json
{
  "entity_id": "ent_abc123",
  "snapshot": {
    "vendor_name": "Acme Corp",
    "amount_due": 1500.0,
    "status": "unpaid"
  },
  "provenance": {
    "vendor_name": "obs_xyz789",
    "amount_due": "obs_xyz789",
    "status": "obs_abc456"
  }
}
```

### 6.2 Provenance Chain

Full [provenance](../vocabulary/canonical_terms.md#provenance) chain:

```
Snapshot Field → Observation → Interpretation (if AI) → Source
```

**Query Pattern:**

```typescript
async function getFieldProvenance(entityId: string, field: string): Promise<ProvenanceChain> {
  const snapshot = await snapshotRepo.findById(entityId);
  const observationId = snapshot.provenance[field];
  const observation = await observationRepo.findById(observationId);
  const sourceMaterial = await sourceRepo.findById(observation.source_material_id);
  const interpretation = observation.interpretation_id
    ? await interpretationRepo.findById(observation.interpretation_id)
    : null;

  return {
    field,
    value: snapshot.snapshot[field],
    observation,
    interpretation,
    sourceMaterial,
  };
}
```

## 7. Testing Patterns

### 7.1 Unit Tests

**Test Determinism:**

```typescript
describe("Reducer determinism", () => {
  it("same observations produce same snapshot", async () => {
    const observations = createTestObservations();
    const snapshot1 = await reducer.computeSnapshot(entityId);
    const snapshot2 = await reducer.computeSnapshot(entityId);

    expect(snapshot1).toEqual(snapshot2);
  });
});
```

**Test Merge Strategies:**

```typescript
describe("Merge strategies", () => {
  it("last_write selects most recent observation", async () => {
    const observations = [
      { id: "obs1", observed_at: new Date("2024-01-01"), fields: { name: "Old" } },
      { id: "obs2", observed_at: new Date("2024-01-02"), fields: { name: "New" } },
    ];

    const result = reducer.mergeField("name", observations, { strategy: "last_write" });
    expect(result.value).toBe("New");
    expect(result.source_observation_id).toBe("obs2");
  });
});
```

### 7.2 Integration Tests

**Test End-to-End Flow:**

```typescript
describe("Observation → Snapshot flow", () => {
  it("creates snapshot from observations", async () => {
    const sourceMaterial = await ingest({
      file_content: invoiceFileBase64,
      mime_type: "application/pdf",
    });
    const observations = await observationRepo.findByEntity(entityId);
    const snapshot = await reducer.computeSnapshot(entityId);

    expect(snapshot.observation_count).toBe(observations.length);
    expect(snapshot.provenance).toBeDefined();
  });
});
```

## 9. Performance Considerations

### 8.1 Entity Snapshot Caching

Snapshots are cached and recomputed only when:

- New observations arrive
- Schema version changes
- Merge policies updated
  **Cache Invalidation:**

```typescript
async function invalidateSnapshot(entityId: string): Promise<void> {
  await snapshotCache.delete(entityId);
  await reducer.computeSnapshot(entityId); // Recompute
}
```

### 8.2 Batch Processing

For bulk snapshot recomputation:

```typescript
async function recomputeSnapshots(entityIds: string[]): Promise<void> {
  await Promise.all(entityIds.map((id) => reducer.computeSnapshot(id)));
}
```

## Agent Instructions

### When to Load This Document

Load `docs/subsystems/reducer.md` when:

- Implementing reducer logic
- Configuring merge policies
- Testing snapshot computation
- Debugging provenance issues
- Understanding four-layer truth model

### Constraints Agents Must Enforce

1. **Reducers MUST be deterministic** (same observations + same schema → same snapshot)
2. **Merge policies MUST be configured** in schema registry
3. **Provenance MUST be tracked** for all snapshot fields
4. **Observations MUST be sorted** deterministically before merging
5. **Converters MUST be applied** during snapshot computation to ensure type consistency
6. **Snapshots MUST conform** to active schema type definitions (via converters if needed)

### Forbidden Patterns

- ❌ Non-deterministic reducers (randomness, timestamps)
- ❌ Missing provenance tracking
- ❌ Ad-hoc merge logic (must use configured policies)
- ❌ Side effects in reducers (must be pure functions)

### Validation Checklist

- [ ] Reducer is deterministic (same observations + same schema → same snapshot)
- [ ] Merge policies configured in schema registry
- [ ] Provenance tracked for all snapshot fields
- [ ] Observations sorted deterministically (observed_at DESC, then id ASC)
- [ ] Reducer is pure function (no side effects)
- [ ] Converters applied during snapshot computation for type consistency
- [ ] Snapshot values conform to active schema types (via converters if needed)
- [ ] Tests verify determinism (same input → same output)
- [ ] Tests verify converter application (old types converted to new types)
- [ ] Integration with schema registry verified
- [ ] Four-layer model respected
