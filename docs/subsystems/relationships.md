# Neotoma Relationships — First-Class Typed Graph Edges
## Scope
This document covers:
- Relationship types and their semantics
- Graph patterns and use cases
- Query patterns for relationships
- Relationship metadata
This document does NOT cover:
- Entity resolution (see `docs/foundation/entity_resolution.md`)
- Graph construction (see `docs/subsystems/ingestion/ingestion.md`)
- Database schema (see `docs/subsystems/schema.md`)
## 1. Relationship Overview
### 1.1 First-Class [Relationships](../vocabulary/canonical_terms.md#relationship)
[Relationships](../vocabulary/canonical_terms.md#relationship) are **first-class typed edges** in Neotoma, not hard-coded foreign keys:
- Stored as observations and snapshots (following entity snapshot pattern)
- Typed with relationship types (PART_OF, CORRECTS, etc.)
- Carry metadata and full provenance tracking
- Queryable and traversable
- Support multiple sources contributing to same relationship

### 1.2 Relationship Architecture

Relationships follow the same **observation-snapshot pattern** as entities:

```
Source → Relationship Observations → Relationship Reducer → Relationship Snapshot
```

**Relationship Observations:**
- Multiple sources can create observations about the same relationship
- Each observation records metadata fields from a specific source
- Observations are immutable and timestamped
- Enable full provenance tracking

**Relationship Snapshots:**
- Computed by merging all observations for a relationship
- Represent current "truth" for relationship metadata
- Deterministic: same observations + merge rules → same snapshot
- Include provenance map: metadata field → observation ID

**Example:**
```
Source A (Invoice PDF):  SETTLES relationship → metadata: {amount: 1500, currency: "USD"}
Source B (Bank Record):  SETTLES relationship → metadata: {amount: 1500, payment_method: "wire"}

Snapshot (merged):       metadata: {amount: 1500, currency: "USD", payment_method: "wire"}
                        provenance: {amount: "obs_A", currency: "obs_A", payment_method: "obs_B"}
```

### 1.3 Open Ontology
Neotoma does **not** hard-code hierarchies:
- No rigid parent-child tables
- Hierarchies **emerge from edges** rather than schema design
- Enables out-of-order ingestion, multiple parents, overlapping summaries, corrections
See [`docs/architecture/architectural_decisions.md`](../architecture/architectural_decisions.md) for architectural rationale.
## 2. Relationship Types

The vocabulary is a **runtime registry**, not a closed set (#1972 / G25). Call
`list_relationship_types` to read what an instance actually accepts, and
`register_relationship_type` to add to it. The table below documents what the
eight canonical **built-ins** mean; it is not the list of types a given
instance permits, and code must never hardcode it.

### 2.1 Core Relationship Types (built-in — not exhaustive)
| Type           | Description                | Example                              |
| -------------- | -------------------------- | ------------------------------------ |
| `PART_OF`      | Hierarchical relationships | Invoice line item part of invoice    |
| `CORRECTS`     | Correction relationships   | Corrected invoice corrects original  |
| `REFERS_TO`    | Reference relationships    | Invoice refers to contract           |
| `SETTLES`      | Settlement relationships   | Payment settles invoice              |
| `DUPLICATE_OF` | Duplicate detection        | Duplicate [entity](../vocabulary/canonical_terms.md#entity) |
| `DEPENDS_ON`   | Dependency relationships   | Task depends on another task         |
| `SUPERSEDES`   | Version relationships      | Updated contract supersedes original |
| `EMBEDS`       | Container embeds asset     | Blog post embeds image               |
### 2.2 Relationship Semantics
**PART_OF:**
- Represents hierarchical containment
- Source is part of target
- Example: `invoice_line_item` PART_OF `invoice`
**CORRECTS:**
- Represents corrections or updates
- Source corrects target
- Example: `corrected_invoice` CORRECTS `original_invoice`
**REFERS_TO:**
- Represents references or mentions
- Source refers to target
- Example: `invoice` REFERS_TO `contract`
**SETTLES:**
- Represents settlement or payment
- Source settles target
- Example: `payment` SETTLES `invoice`
**DUPLICATE_OF:**
- Represents duplicate detection
- Source is duplicate of target
- Example: `duplicate_entity` DUPLICATE_OF `original_entity`
**DEPENDS_ON:**
- Represents dependencies
- Source depends on target
- Example: `task_b` DEPENDS_ON `task_a`
**SUPERSEDES:**
- Represents versioning
- Source supersedes target
- Example: `contract_v2` SUPERSEDES `contract_v1`
**EMBEDS:**
- Represents container-to-embedded-asset inclusion
- Source (container) embeds target (asset); e.g. post embeds image, document embeds attachment
- Use for images in posts, attachments in documents, media in pages (target is reusable across containers)
- Example: `blog_post` EMBEDS `image`
## 3. Graph Patterns
### 3.1 Hierarchical Patterns
**Invoice Hierarchy:**
```
invoice (entity)
  ├─ invoice_line_item_1 (entity) PART_OF invoice
  ├─ invoice_line_item_2 (entity) PART_OF invoice
  └─ invoice_line_item_3 (entity) PART_OF invoice
```
**Query Pattern:**
```typescript
async function getInvoiceLineItems(invoiceId: string): Promise<Entity[]> {
  const relationships = await relationshipRepo.findBySource(
    invoiceId,
    "PART_OF"
  );
  return relationships.map((rel) => rel.target_entity_id);
}
```
### 3.2 Correction Patterns
**Invoice Correction Chain:**
```
original_invoice (entity)
  └─ corrected_invoice (entity) CORRECTS original_invoice
      └─ final_invoice (entity) CORRECTS corrected_invoice
```
**Query Pattern:**
```typescript
async function getCorrections(entityId: string): Promise<Entity[]> {
  const relationships = await relationshipRepo.findByTarget(
    entityId,
    "CORRECTS"
  );
  return relationships.map((rel) => rel.source_entity_id);
}
```
### 3.3 Settlement Patterns
**Payment Settlement:**
```
invoice (entity)
  └─ payment (entity) SETTLES invoice
```
**Query Pattern:**
```typescript
async function getSettlements(entityId: string): Promise<Entity[]> {
  const relationships = await relationshipRepo.findByTarget(
    entityId,
    "SETTLES"
  );
  return relationships.map((rel) => rel.source_entity_id);
}
```
## 4. Relationship Metadata
### 4.1 Metadata Structure
Relationships can carry metadata:
```typescript
interface Relationship {
  id: string;
  relationship_type: RelationshipType;
  source_entity_id: string;
  target_entity_id: string;
  source_material_id?: string;
  metadata?: {
    confidence?: number;
    notes?: string;
    [key: string]: any;
  };
  created_at: Date;
}
```
### 4.2 Metadata Examples
**SETTLES Relationship:**
```json
{
  "relationship_type": "SETTLES",
  "source_entity_id": "ent_payment_123",
  "target_entity_id": "ent_invoice_456",
  "metadata": {
    "amount": 1500.0,
    "currency": "USD",
    "payment_method": "bank_transfer"
  }
}
```
**PART_OF Relationship:**
```json
{
  "relationship_type": "PART_OF",
  "source_entity_id": "ent_line_item_789",
  "target_entity_id": "ent_invoice_456",
  "metadata": {
    "quantity": 2,
    "unit_price": 750.0
  }
}
```
## 5. Query Patterns
### 5.1 Find Relationships
**By Source:**
```typescript
async function getOutboundRelationships(
  entityId: string,
  type?: RelationshipType
): Promise<Relationship[]> {
  return await relationshipRepo.findBySource(entityId, type);
}
```
**By Target:**
```typescript
async function getInboundRelationships(
  entityId: string,
  type?: RelationshipType
): Promise<Relationship[]> {
  return await relationshipRepo.findByTarget(entityId, type);
}
```
**By Type:**
```typescript
async function getRelationshipsByType(
  type: RelationshipType
): Promise<Relationship[]> {
  return await relationshipRepo.findByType(type);
}
```
### 5.2 Graph Traversal
**Find All Related Entities:**
```typescript
async function getRelatedEntities(
  entityId: string,
  maxDepth: number = 1
): Promise<Entity[]> {
  const visited = new Set<string>();
  const queue = [{ id: entityId, depth: 0 }];
  const entities: Entity[] = [];
  while (queue.length > 0) {
    const { id, depth } = queue.shift()!;
    if (visited.has(id) || depth > maxDepth) continue;
    visited.add(id);
    const relationships = await relationshipRepo.findBySource(id);
    for (const rel of relationships) {
      entities.push(await entityRepo.findById(rel.target_entity_id));
      queue.push({ id: rel.target_entity_id, depth: depth + 1 });
    }
  }
  return entities;
}
```

### 5.3 Pagination Ordering

Relationship list and graph endpoints MUST order results by `last_observation_at DESC, relationship_key ASC`.

- **Primary sort:** `last_observation_at DESC` (most recently observed relationships first) — the business-meaningful field.
- **Tiebreaker:** `relationship_key ASC`. `relationship_key` is the `relationship_snapshots` PRIMARY KEY (stable and unique), so it is a deterministic tiebreaker. Two relationships sharing the same `last_observation_at` always paginate in the same order across executions.

Without a unique tiebreaker, rows with equal `last_observation_at` order arbitrarily, which makes pagination nondeterministic (a row can repeat or be skipped across pages). This follows the tiebreaker rule in [`docs/architecture/determinism.md`](../architecture/determinism.md) (§3.2 Deterministic Sorting): primary sort on a business-meaningful field, secondary sort on a unique stable field.

**Applies to:**
- `/list_relationships` (MCP)
- `/retrieve_graph_neighborhood` (MCP)
- `GET /relationships` (HTTP)
- `relationships.ts` service methods `getRelationshipsForEntity` and `getRelationshipsByType` (per PR #1500)

Any new paginated relationship query MUST use this ordering rather than reintroducing an order that lacks a unique tiebreaker.

**Origin:** issue #368 / PR #1491, which fixed nondeterministic relationship pagination.

## 6. Relationship Observations and Snapshots

### 6.1 Creating Relationship Observations

**Multiple Sources Pattern:**
```typescript
// Source A: Invoice PDF discovers SETTLES relationship
await createRelationshipObservations(
  [
    {
      relationship_type: "SETTLES",
      source_entity_id: "payment_123",
      target_entity_id: "invoice_456",
      metadata: {
        amount: 1500,
        currency: "USD",
      },
    },
  ],
  "source_invoice_pdf",
  "interpretation_001",
  userId,
  0, // AI interpretation priority
);

// Source B: Bank record discovers same SETTLES relationship
await createRelationshipObservations(
  [
    {
      relationship_type: "SETTLES",
      source_entity_id: "payment_123",
      target_entity_id: "invoice_456",
      metadata: {
        amount: 1500,
        payment_method: "wire_transfer",
        transaction_id: "TXN789",
      },
    },
  ],
  "source_bank_record",
  "interpretation_002",
  userId,
  100, // High priority (bank record more authoritative)
);
```

**Endpoints must be entities the caller owns.** `create_relationship`, `create_relationships` and the relationship leg of `store` (HTTP, MCP and CLI all reach the same `relationshipsService.createRelationship`) require both `source_entity_id` and `target_entity_id` to be existing entities owned by the authenticated user. An endpoint that does not exist and one owned by another user are refused with the same error (`404 RESOURCE_NOT_FOUND` over HTTP, `Entity not found: <id>` over MCP), so the refusal reveals nothing about other users' data. Store the entity first (or in the same `store` call, referenced by index), then link it.

**How each surface reports a refusal.** The direct calls fail the request: `create_relationship` returns the error above, and `create_relationships` lists each failed item in its `errors` array with its index. The relationship leg of `store` does not fail the call. The entities in the call are written, and each relationship is attempted on its own:

- `relationships_created` lists every relationship that was written (`relationship_type`, `source_entity_id`, `target_entity_id`). It is present on every `store` response over HTTP and MCP, on the structured path and the interpretation path, and on `create_interpretation`.
- For a `store` request that carries `relationships`, `relationships_refused` is always present (`[]` when all edges land), and `complete` is `false` if any requested edge was refused or the request was a plan (`commit: false`), or the reply replays an existing result, otherwise `true`. On replay, no edges were attempted in this call; an empty refusal array does not establish completion, so verify the graph. Each refusal entry carries `relationship_index` (its position in the request's `relationships` array), the type, whichever endpoint ids or indexes resolved, a stable `code`, a `reason`, and sometimes a `hint`. `create_interpretation` continues to omit `relationships_refused` when none was refused. Codes:
  - `RELATIONSHIP_ENDPOINT_NOT_FOUND`: an endpoint is not an entity the caller owns. The reason reads "Endpoint entity not found or not accessible." for a missing entity and for another user's entity alike.
  - `RELATIONSHIP_REFERENCE_UNRESOLVED`: `source_index`/`target_index` did not point at an entity in the same call.
  - `RELATIONSHIP_INVALID_ENTITY_ID`: a supplied entity id is not well formed (HTTP).
  - `unregistered_relationship_type`: the type is not in the registry; the hint names `list_relationship_types` and `register_relationship_type`.
  - `RELATIONSHIP_NOT_CREATED`: any other failure, such as a cycle in an acyclic type.

A caller that names relationships in `store` should check `relationships_refused` rather than assume every requested edge exists.
File-only stores cannot create requested edges; each supplied relationship is reported as refused with `RELATIONSHIP_NOT_CREATED`.

**Restore revives only a relationship the caller already holds.** `restore_relationship` (MCP and `POST /restore_relationship`) writes a restoration observation only when the caller already has an observation of that relationship, no other user holds a snapshot under that key, both endpoints are entities the caller owns, and the type is registered. Anything else gets the same not-found response (`404 RESOURCE_NOT_FOUND` over HTTP, `Relationship not found` with `code: RESOURCE_NOT_FOUND` over MCP), whether the relationship is missing or belongs to someone else. Restore never creates a new relationship; use `create_relationship` for that. `restore_entity` applies the same rule to entities: only an entity the caller owns can be restored.

### 6.2 Querying Relationship Snapshots

**Get Specific Relationship:**
```typescript
const { relationshipsService } = await import("./services/relationships.js");

const snapshot = await relationshipsService.getRelationshipSnapshot(
  "SETTLES",
  "payment_123",
  "invoice_456",
  userId,
);

console.log(snapshot.snapshot); // Merged metadata
console.log(snapshot.provenance); // Field → observation_id map
console.log(snapshot.observation_count); // Number of sources
```

**List All Relationships for Entity:**
```typescript
const snapshots = await relationshipsService.getRelationshipsForEntity(
  "invoice_456",
  "incoming", // or "outgoing" or "both"
);

for (const snapshot of snapshots) {
  console.log(`${snapshot.relationship_type}: ${snapshot.source_entity_id} → ${snapshot.target_entity_id}`);
  console.log(`Metadata:`, snapshot.snapshot);
  console.log(`From ${snapshot.observation_count} sources`);
}
```

### 6.3 Provenance Tracking

Every field in a relationship snapshot traces to its source observation:

```typescript
const snapshot = await relationshipsService.getRelationshipSnapshot(
  "SETTLES",
  "payment_123",
  "invoice_456",
  userId,
);

// Snapshot: {amount: 1500, currency: "USD", payment_method: "wire_transfer"}
// Provenance: {amount: "obs_A", currency: "obs_A", payment_method: "obs_B"}

// Trace amount field to its source
const amountObservationId = snapshot.provenance.amount;
const { data: observation } = await db
  .from("relationship_observations")
  .select("source_id, observed_at, metadata")
  .eq("id", amountObservationId)
  .single();

console.log(`Amount field came from source ${observation.source_id}`);
```

### 6.4 Merge Strategies

Relationship snapshots use the same merge strategies as entity snapshots:

| Strategy           | Behavior                                           | Default |
| ------------------ | -------------------------------------------------- | ------- |
| `last_write`       | Most recent observation wins                       | ✓       |
| `highest_priority` | Observation with highest source_priority wins      |         |
| `most_specific`    | Observation with highest specificity_score wins    |         |
| `merge_array`      | Merge array values from all observations           |         |

**Default:** All relationship metadata fields use `last_write` strategy (most recent observation wins).

### 6.5 Idempotence

Relationship observations are idempotent:

```typescript
// Same source creates same observation twice
await createRelationshipObservations([rel], "source_A", null, userId);
await createRelationshipObservations([rel], "source_A", null, userId);

// Result: Only ONE observation created
// Unique constraint: (source_id, interpretation_id, relationship_key, canonical_hash, user_id)
```

### 6.6 Relationship-Type Discovery Before Deletion

`delete_relationship` requires the exact `relationship_type` between two entities. A caller that knows only the two entity IDs discovers the type via `list_relationships` before deleting:

```typescript
// 1. Discover the relationship_type(s) between two entities.
const { relationships } = await listRelationships({
  source_entity_id: "payment_123",
  target_entity_id: "invoice_456",
});
// Each row carries its relationship_type.
const type = relationships[0]?.relationship_type; // e.g. "SETTLES"

// 2. Delete with the discovered type.
await deleteRelationship({
  relationship_type: type,
  source_entity_id: "payment_123",
  target_entity_id: "invoice_456",
});
```

**Discovery-before-delete is an invariant of `delete_relationship`.** The handler verifies that a live (non-deleted) edge matches the supplied `(relationship_type, source_entity_id, target_entity_id)` triple before writing the deletion observation. A triple that matches no live edge returns `404 RESOURCE_NOT_FOUND` with a structured `details.hint` pointing back to `list_relationships`, rather than silently writing a no-op deletion observation for an edge that never existed (see `deletion.md` § Relationship deletion).

**`list_relationships` filters soft-deleted edges by default.** A deleted relationship's snapshot row persists (deletion is recorded as a deletion observation, never an in-place mutation), but `list_relationships` excludes rows whose highest-priority observation is a deletion. This keeps the discovery flow self-consistent: after a successful delete, the edge no longer appears, so a caller will not re-offer it and re-delete it into the `404`. The filter is implemented once in `relationshipsService.filterDeletedRelationships` and shared by every read path (`getRelationshipsForEntity`, `getRelationshipsByType`, and both the HTTP and MCP `list_relationships` surfaces). Pass `include_deleted: true` to include soft-deleted edges for audit or history.

### 7.1 Creating Relationships (Legacy Pattern)

**Note:** This section describes the legacy direct relationship creation pattern. New code should use relationship observations (see section 6).

**During [Ingestion](../vocabulary/canonical_terms.md#ingestion):**
```typescript
async function createRelationships(
  sourceMaterialId: string,
  entities: Entity[],
  extractedFields: any
): Promise<void> {
  // Example: Invoice line items PART_OF invoice
  if (extractedFields.line_items) {
    const invoiceEntity = entities.find((e) => e.type === "invoice");
    for (const lineItem of extractedFields.line_items) {
      const lineItemEntity = await resolveEntity(lineItem);
      await relationshipRepo.create({
        relationship_type: "PART_OF",
        source_entity_id: lineItemEntity.id,
        target_entity_id: invoiceEntity.id,
        source_material_id: sourceMaterialId,
      });
    }
  }
}
```
**Via MCP Action:**
```typescript
async function mcp_create_relationship(
  type: RelationshipType,
  sourceId: string,
  targetId: string,
  metadata?: any
): Promise<Relationship> {
  return await relationshipRepo.create({
    relationship_type: type,
    source_entity_id: sourceId,
    target_entity_id: targetId,
    metadata,
  });
}
```
## 8. Cycle Detection
### 8.1 Preventing Cycles
Cycle checking is opt-in per registered relationship type via the `acyclic` field on the relationship-type registry (`src/services/relationship_types/registry.ts`) — it is not a blanket rule over `RelationshipType`. The built-in `PART_OF` and `DEPENDS_ON` types carry `acyclic: true`; a custom type registered without that flag is not cycle-checked. Discover a type's registration (including its `acyclic` flag) via `list_relationship_types`.

The check is enforced in `RelationshipsService.assertAcyclicWrite` (`src/services/relationships.ts`), called from `createRelationship` before every write. It is:
- **Type-scoped** — the traversal graph is built only from edges of the same `relationship_type` being written, not the whole relationship table.
- **Tenant-scoped** — edges are read for the writing user only (`user_id` filter), so one tenant's edges cannot cause another tenant's write to be refused.
- **Depth-bounded** — the DFS from the candidate target back toward the candidate source refuses the write once it has visited 1000 nodes, rather than risking an unbounded walk on a large graph.
- **Fail-closed on a corrupt or unreadable registry row.** `isRelationshipTypeAcyclic` resolves a type's `acyclic` flag by parsing the registry row's `definition` column. A `definition` that fails to parse (malformed JSON, a partial write, a future migration) is treated as `{ acyclic: true }` — the restrictive branch — rather than `{}`, so a corrupt row can never silently disable cycle checking. The parse failure is logged; the write still proceeds if it passes the DFS check.

**Cycle Detection (as implemented):**
```typescript
// src/services/relationships.ts — RelationshipsService.assertAcyclicWrite
private async assertAcyclicWrite(params: {
  relationship_type: string;
  source_entity_id: string;
  target_entity_id: string;
  user_id: string;
}): Promise<void> {
  if (!(await isRelationshipTypeAcyclic(params.relationship_type, params.user_id))) return;
  const edges = await this.getRelationshipsByType(params.relationship_type, false, params.user_id);
  // Build a same-type, same-tenant adjacency map, then DFS from target back
  // toward source, refusing the write if source is reachable (a cycle would
  // form) or if the traversal exceeds 1000 visited nodes.
}
```

## Related Documents

- [`docs/subsystems/sources.md`](./sources.md) — Source storage and reinterpretation
- [`docs/subsystems/interpretations.md`](./interpretations.md) — Interpretation record type (versioned extraction attempts)
- [`docs/subsystems/observation_architecture.md`](./observation_architecture.md) — Observation-snapshot model that relationship snapshots follow
- [`docs/subsystems/timeline_events.md`](./timeline_events.md) — Timeline event record type
- [`docs/subsystems/entities.md`](./entities.md) — Canonical entity row at the ends of every relationship
- [`docs/subsystems/entity_snapshots.md`](./entity_snapshots.md) — Reducer output for entities connected by relationships
- [`docs/subsystems/entity_merge.md`](./entity_merge.md) — Entity merge mechanics
- [`docs/architecture/determinism.md`](../architecture/determinism.md) — Determinism doctrine

## Agent Instructions
### When to Load This Document
Load `docs/subsystems/relationships.md` when:
- Creating relationships between entities
- Querying entity graphs
- Understanding relationship types
- Implementing graph traversal logic
### Constraints Agents Must Enforce
1. **Relationships MUST be typed** (use defined relationship types)
2. **No hard-coded hierarchies** (use relationships instead)
3. **Cycles MUST be prevented** for hierarchical types
4. **Metadata MUST be structured** (use JSONB schema)
5. **Both endpoints MUST be entities the caller owns** (see § 6.1)
6. **Restore MUST only revive a relationship the caller already holds** (see § 6.1)
### Forbidden Patterns
- ❌ Hard-coded parent-child foreign keys
- ❌ Untyped relationships (must specify type)
- ❌ Cycles in PART_OF or DEPENDS_ON relationships
- ❌ Direct entity updates (use relationships)
