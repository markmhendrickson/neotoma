# Neotoma Observation Architecture — Three-Layer Truth Model

**Authoritative Vocabulary:** [`docs/vocabulary/canonical_terms.md`](../vocabulary/canonical_terms.md)

## Scope

This document covers:
- Three-layer truth model overview
- Observation lifecycle
- Snapshot computation flow
- Provenance tracking
- Integration with existing event-sourcing foundation
This document does NOT cover:
- Reducer implementation details (see `docs/subsystems/reducer.md`)
- Schema registry patterns (see `docs/subsystems/schema_registry.md`)
- Relationship patterns (see `docs/subsystems/relationships.md`)
## 1. Three-Layer Truth Model
### 1.1 Model Overview
Neotoma implements a three-layer truth model:
```
Source → Interpretation (with config) → Observation → EntitySnapshot
```
**Layers:**
1. **[Source](../vocabulary/canonical_terms.md#source)** — content-addressed raw storage (files, external URLs, structured JSON)
2. **[Interpretation](../vocabulary/canonical_terms.md#interpretation)** — versioned interpretation attempt with config logging (provider, model, temperature, prompt_hash)
3. **[Observation](../vocabulary/canonical_terms.md#observation)** — granular, source-specific facts [extracted](../vocabulary/canonical_terms.md#extraction) via [interpretation](../vocabulary/canonical_terms.md#interpretation)
4. **[Snapshot](../vocabulary/canonical_terms.md#snapshot)** — deterministic [reducer](../vocabulary/canonical_terms.md#reducer) output representing current truth
**Key Principle:** An observation records its write context. `source_id` is nullable for corrections, and `interpretation_id` is nullable for corrections and structured writes. Observations produced by an interpretation link to its config for audit, without a replay-determinism guarantee.
**Model Diagram:**
```mermaid
%%{init: {'theme':'neutral'}}%%
flowchart TD
    SourceNode[Source]
    Interpretation[Interpretation]
    Observation[Observation]
    Entity[Entity]
    Snapshot[EntitySnapshot]
    SourceNode -->|Versioned Interpretation| Interpretation
    Interpretation -->|Extract| Observation
    Observation -->|Merge via Reducer| Snapshot
    Entity -.->|Target| Observation
    Entity -.->|Represents| Snapshot
    Interpretation -.->|"Config: model, temp, prompt_hash"| Interpretation
```
### 1.2 Key Benefits
- **Decouples ingestion order from truth:** Observations can arrive in any order
- **Enables multi-source merging:** Multiple sources contribute observations about same entity
- **Provides available provenance:** A snapshot field traces to its observation; source and interpretation config links are available when present
- **Supports deterministic merging:** Reducers compute snapshots deterministically
- **Enables reinterpretation:** Same source can be reinterpreted with new models; reinterpretation adds observations without editing existing ones
- **Auditability without replay determinism:** Interpretation config logged; outputs may vary
See [`docs/architecture/architectural_decisions.md`](../architecture/architectural_decisions.md) for complete architectural rationale and [`docs/subsystems/sources.md`](./sources.md) for source and interpretation details.
## 2. Observation Lifecycle
### 2.1 Observation Creation
Observations are created during ingestion:
1. **Extract Fields:** Use schema-specific extraction rules
2. **Categorize Fields:** Separate known (match schema) vs unknown (raw_fragments)
3. **Resolve Entities:** Identify entities mentioned in extracted fields (user-scoped)
4. **Create Observations:** For each entity, create observation with:
   - `entity_id` — target entity
   - `entity_type` — entity type
   - `schema_version` — schema version used
   - `source_id` — [source](../vocabulary/canonical_terms.md#source) that produced this [observation](../vocabulary/canonical_terms.md#observation)
   - `interpretation_id` — [interpretation](../vocabulary/canonical_terms.md#interpretation) that created this
   - `observed_at` — observation timestamp
   - `specificity_score` — how specific this observation is
   - `source_priority` — priority of source
   - `fields` — granular facts
   - `user_id` — user who owns this observation
**Source Priority Levels:**
| Source | Priority | Use Case |
|--------|----------|----------|
| AI [interpretation](../vocabulary/canonical_terms.md#interpretation) | 0 | Automated [extraction](../vocabulary/canonical_terms.md#extraction) |
| Unified `ingest` (structured) | 100 | Agent-provided facts |
| `correct()` | 1000 | Correction precedence when the current schema projects the field and the observation remains stored and associated with the entity |
**Example:**
```typescript
const observation = {
  entity_id: "ent_acme_corp",
  entity_type: "company",
  schema_version: "1.0",
  source_id: "src_abc123",
  interpretation_id: "run_xyz",
  observed_at: new Date("2024-01-15"),
  specificity_score: 0.9,
  source_priority: 0,                // AI interpretation
  fields: {
    name: "Acme Corp",
    address: "123 Main St",
    tax_id: "12-3456789",
  },
  user_id: "user_123",
};
```
### 2.2 Correction Observations
User corrections are modeled as high-priority observations:
```typescript
const correctionObservation = {
  entity_id: "ent_acme_corp",
  entity_type: "company",
  schema_version: "1.0",
  source_id: null,                   // No source for corrections
  interpretation_id: null,       // No interpretation
  observation_source: null,      // Never declared: public writes always stamp one, corrections never do
  observed_at: new Date(),
  specificity_score: 1.0,            // Maximum specificity
  source_priority: 1000,             // Overrides lower-priority observations
  fields: {
    name: "Acme Corporation",        // Corrected value
  },
  user_id: "user_123",
};
```
**Key property:** Reinterpretation does not remove corrections. While the current schema projects the field and the correction remains stored and associated with the entity, it keeps overriding values from a reinterpreted source and outlasts every other write to the same field, whatever the field's merge rule and whatever the other write's `source_priority` or `observation_source`, until a later correction replaces it; on a `merge_array` field the later correction replaces the whole array (merge_array_by_key fields excepted: corrections combine by key) ([reducer §3.6](reducer.md)).
### 2.2 Observation Storage
Observations are stored in `observations` table:
- Normal writes and corrections do not edit stored content; lifecycle operations are listed in [§2.4](#24-observation-row-lifecycle).
- Multiple observations can exist for same entity
- Indexed by `entity_id` and `observed_at`
- Linked to a [source](../vocabulary/canonical_terms.md#source) via nullable `source_id`
See [`docs/subsystems/schema.md`](./schema.md) for database schema details.
### 2.3 Observation Querying
**Find Observations for Entity:**
```typescript
async function getObservations(entityId: string): Promise<Observation[]> {
  return await observationRepo.findByEntity(entityId);
}
```
**Find Observations by [Source](../vocabulary/canonical_terms.md#source):**
```typescript
async function getObservationsBySource(
  sourceId: string
): Promise<Observation[]> {
  return await observationRepo.findBySource(sourceId);
}
```
### 2.4 Observation row lifecycle

Normal writes, corrections, and reinterpretation insert new observations rather than editing the stored content of earlier ones. Other write paths have narrower behavior:

- Entity merge reassigns `entity_id` in `src/services/entity_merge.ts` and `src/services/observation_storage.ts`; entity split reassigns it in `src/services/entity_split.ts`.
- Schema-lag repair rollback deletes its sentinel observations in `src/services/schema_lag_repair.ts`; sandbox reset deletes that user's observations in `src/services/sandbox/sessions.ts`.
- The internal deletion routines in `src/services/gdpr_deletion.ts` can rewrite `fields` in place (`cryptographicErasure`) or delete observation rows (`physicalDeletion`). These are internal routines; there is no supported public path that completes hard erasure.
- `neotoma db migrate-encryption` rewrites stored `fields` to encrypt or decrypt them in `src/cli/commands/db.ts`; this changes the stored representation without revising the logical fact. Normal SQLite adapter encryption in `src/repositories/sqlite/local_db_adapter.ts` transforms values on write and read, and is not a separate observation-row update path. No separate key-migration observation update path was found in `src`.

These exceptions mean a retained observation's entity association, stored representation, or existence can change. They do not authorize a normal write to edit an earlier fact.

## 3. Entity Snapshot Computation Flow
### 3.1 Reducer Execution
Snapshots are computed by reducers:
1. **Load Observations:** Fetch all observations for entity
2. **Load Schema:** Get schema definition and merge policies
3. **Sort Observations:** Sort by `observed_at DESC` (deterministic)
4. **Apply Merge Policies:** For each field, apply merge strategy
5. **Store Snapshot:** Save snapshot with provenance
**Flow Diagram:**
```mermaid
%%{init: {'theme':'neutral'}}%%
flowchart TD
    Start[New Observation Created] --> LoadObs[Load All Observations<br/>for Entity]
    LoadObs --> LoadSchema[Load Schema +<br/>Merge Policies]
    LoadSchema --> Sort[Sort Observations<br/>by observed_at DESC]
    Sort --> Loop[For Each Field]
    Loop --> GetPolicy[Get Merge Policy]
    GetPolicy --> ApplyStrategy[Apply Merge Strategy]
    ApplyStrategy --> StoreProvenance[Store Value +<br/>Provenance]
    StoreProvenance --> NextField{More Fields?}
    NextField -->|Yes| Loop
    NextField -->|No| CreateSnapshot[Create Snapshot]
    CreateSnapshot --> StoreSnapshot[Store Snapshot]
    style Start fill:#e1f5ff
    style StoreSnapshot fill:#e6ffe6
    style ApplyStrategy fill:#fff4e6
```
### 3.2 Merge Strategies
Reducers support multiple merge strategies:
- **Last Write Wins:** Most recent observation wins
- **Highest Priority:** Highest `source_priority` wins
- **Most Specific:** Highest `specificity_score` wins
- **Merge Array:** Combine all values into array
See [`docs/subsystems/reducer.md`](./reducer.md) for complete merge strategy details.
### 3.3 Entity Snapshot Storage
Snapshots are stored in `entity_snapshots` table:
- Computed deterministically from observations
- Include provenance mapping (field → observation_id)
- Cached and recomputed on new observations
- Indexed by `entity_id` (primary key)
## 4. [Provenance](../vocabulary/canonical_terms.md#provenance) Tracking
### 4.1 [Provenance](../vocabulary/canonical_terms.md#provenance) Chain
Every [entity snapshot](../vocabulary/canonical_terms.md#entity-snapshot) field traces to an observation. When present, source and interpretation links extend that chain:
```
Snapshot Field → Observation → Interpretation (with config) → Source
```
**Example:**
```
snapshot.vendor_name = "Acme Corp"
  → observation_123
    → interpretation_456 (gpt-4o-mini, temp=0, prompt_v3)
      → source_789 (invoice.pdf, SHA-256: abc123...)
```
**Key Fields:**
- `observation.source_id` — nullable link to a [source](../vocabulary/canonical_terms.md#source)
- `observation.interpretation_id` — nullable link to an [interpretation](../vocabulary/canonical_terms.md#interpretation)
- `interpretation.interpretation_config` — model, temperature, prompt_hash, code_version
This enables questions like:
- "What raw content produced this observation?" → `source_id`
- "How was this observation extracted?" → `interpretation_id` → `interpretation_config`
- "Can I replay this extraction?" → No (AI is non-deterministic), but config is logged for audit
### 4.2 Provenance Query
**Get Field Provenance:**
```typescript
async function getFieldProvenance(
  entityId: string,
  field: string
): Promise<ProvenanceChain> {
  const snapshot = await snapshotRepo.findById(entityId);
  const observationId = snapshot.provenance[field];
  const observation = await observationRepo.findById(observationId);
  
  // Get interpretation (if AI-derived)
  const interpretation = observation.interpretation_id
    ? await interpretationRepo.findById(observation.interpretation_id)
    : null;
  
  // Get source
  const source = observation.source_id ? await sourceRepo.findById(observation.source_id) : null;
  return {
    field,
    value: snapshot.snapshot[field],
    observation,
    interpretation,  // Includes config: model, temperature, prompt_hash
    source,             // Includes content_hash, storage_url
  };
}
```
### 4.3 Timeline View (Primary Historical Inspection)
Provenance enables timeline view—the primary way to understand entity evolution:
- Shows how entity properties changed over time as new observations arrived
- Tracks corrections and updates across multiple documents
- Shows source priority and specificity
- Enables "why did this value change?" queries
- **Historical entity state is more important than record historical state** — entities are the primary unit of truth that agents query and reason about
## 5. Integration with Event-Sourcing
### 5.1 Event-Sourcing Foundation
Neotoma's event-sourcing foundation (FU-050) provides:
- `state_events` table (event log)
- Reducer infrastructure (apply events → compute state)
- Replay of currently stored events
- Event emission patterns
### 5.2 Observation Integration
Observations integrate with event-sourcing:
- **Observation Creation:** Emits `ObservationCreated` event
- **Snapshot Computation:** Emits `SnapshotComputed` event
- **Historical Replay (Primary):** Observations can be replayed to recompute entity snapshots as recorded by any write-time cutoff (`at` filters `observed_at`; `at_ingested` filters `created_at`; neither is valid time)—this is the primary historical inspection capability since entities evolve over time as new observations arrive
**Event Emission:**
```typescript
async function createObservation(observation: Observation): Promise<void> {
  await observationRepo.create(observation);
  // Emit event (integrates with FU-050)
  await eventRepo.emit({
    event_type: "ObservationCreated",
    aggregate_id: observation.entity_id,
    aggregate_type: "Entity",
    payload: observation,
    timestamp: new Date(),
  });
  // Trigger reducer
  await reducerEngine.computeSnapshot(observation.entity_id);
}
```
### 5.3 Repository Abstractions
Observations use repository abstractions (FU-051):
- `ObservationRepository` — observation storage
- `SnapshotRepository` — snapshot storage
- Domain logic isolated from storage
## 6. Multi-Source Entity Resolution
### 6.1 Multiple Sources
Observations enable multi-source entity resolution:
- Multiple documents can contribute observations about same entity
- Reducers merge observations deterministically
- Provenance tracks which source contributed each field
**Example:**
```
Entity: Acme Corp
Observation 1 (from invoice.pdf):
  - name: "Acme Corp"
  - address: "123 Main St"
  - tax_id: "12-3456789"
Observation 2 (from contract.pdf):
  - name: "Acme Corporation"
  - address: "123 Main Street"
  - contact_email: "info@acme.com"
Snapshot (merged):
  - name: "Acme Corp" (from observation 1, highest priority)
  - address: "123 Main St" (from observation 1, last write)
  - tax_id: "12-3456789" (from observation 1)
  - contact_email: "info@acme.com" (from observation 2)
```
### 6.2 Conflict Resolution
Reducers resolve conflicts via merge policies:
- **Priority-based:** Higher `source_priority` wins
- **Specificity-based:** Higher `specificity_score` wins
- **Time-based:** Most recent observation wins
- **Array merge:** Combine all values
## 7. Raw Fragments and Schema Discovery
### 7.1 Unknown Fields
Unknown fields (don't match schema) stored in `raw_fragments`:
- Typed envelopes (type metadata)
- Frequency tracking
- Enables schema discovery
### 7.2 Automated Schema Promotion
Raw fragments enable automated schema promotion:
1. **Pattern Detection:** Analyze raw_fragments for patterns
2. **Frequency Analysis:** Identify high-frequency unknown fields
3. **Schema Suggestions:** Propose schema updates
4. **Migration:** Deterministic migration to new schema
See [`docs/architecture/schema_expansion.md`](../architecture/schema_expansion.md) for promotion pipeline details.
## 8. Entity Merge and Observation Rewriting
### 8.1 Merge Mechanism
When duplicate entities are merged, observations are rewritten:
```typescript
async function mergeEntities(
  fromEntityId: string,
  toEntityId: string,
  userId: string
): Promise<void> {
  // 1. Validate same-user ownership
  // 2. Rewrite observations: UPDATE entity_id = toEntityId WHERE entity_id = fromEntityId
  // 3. Mark from_entity as merged: merged_to_entity_id = toEntityId
  // 4. Delete snapshot for from_entity
  // 5. Recompute snapshot for to_entity
}
```
### 8.2 Observation Redirect
If an observation is created targeting a merged entity, it should redirect to the target:
```typescript
async function createObservation(entityId: string, userId: string, fields: any) {
  // Check if entity is merged
  const entity = await getEntity(entityId, userId);
  
  // Redirect if merged
  const targetEntityId = entity.merged_to_entity_id || entityId;
  
  await observationRepo.create({
    entity_id: targetEntityId,  // Redirected
    user_id: userId,
    fields,
    // ...
  });
}
```
### 8.3 Merged Entity Exclusion
Default queries should exclude merged entities:
```typescript
async function queryEntities(userId: string, filters: any) {
  return await db
    .from('entities')
    .select('*')
    .eq('user_id', userId)
    .is('merged_to_entity_id', null)  // Exclude merged
    .match(filters);
}
```
See [`docs/subsystems/entity_merge.md`](./entity_merge.md) for complete merge semantics.

## Related Documents

- [`docs/subsystems/sources.md`](./sources.md) — Source storage and the source ↔ interpretation lifecycle
- [`docs/subsystems/interpretations.md`](./interpretations.md) — Dedicated reference for the interpretations record type
- [`docs/subsystems/relationships.md`](./relationships.md) — Typed graph edges between entities
- [`docs/subsystems/timeline_events.md`](./timeline_events.md) — Timeline events derived from observations and snapshots
- [`docs/subsystems/entities.md`](./entities.md) — Canonical entity row that observations describe
- [`docs/subsystems/entity_snapshots.md`](./entity_snapshots.md) — Deterministic reducer output from observations, with provenance map
- [`docs/subsystems/entity_merge.md`](./entity_merge.md) — Merge semantics for observations across entities
- [`docs/architecture/determinism.md`](../architecture/determinism.md) — Determinism doctrine

## Agent Instructions
### When to Load This Document
Load `docs/subsystems/observation_architecture.md` when:
- Understanding the four-layer truth model
- Implementing observation creation
- Working with snapshots and provenance
- Debugging multi-source entity resolution
- Integrating with event-sourcing foundation
### Constraints Agents Must Enforce
1. **Normal writes and corrections do not edit stored observation content.** See [§2.4](#24-observation-row-lifecycle) for lifecycle paths that reassign, remove, or rewrite rows. Stored source content is not edited either; only ingest bookkeeping on a source row is updated.
2. **Snapshots MUST be computed by reducers** (not directly updated)
3. **Provenance MUST be tracked** (every field traces to observation)
4. **Schema version MUST be referenced** (for deterministic replay)
### Forbidden Patterns
- ❌ Editing an existing observation to revise a recorded fact through normal writes or corrections
- ❌ Direct snapshot updates (must use reducers)
- ❌ Missing provenance tracking
- ❌ Schema version mismatches
### Validation Checklist
- [ ] Normal writes and corrections add observations without editing stored content; lifecycle exceptions follow [§2.4](#24-observation-row-lifecycle)
- [ ] [Snapshots](../vocabulary/canonical_terms.md#snapshot) computed via [reducers](../vocabulary/canonical_terms.md#reducer) only
- [ ] [Provenance](../vocabulary/canonical_terms.md#provenance) tracked for all [entity snapshot](../vocabulary/canonical_terms.md#entity-snapshot) fields
- [ ] [Entity schema](../vocabulary/canonical_terms.md#entity-schema) version referenced in [observations](../vocabulary/canonical_terms.md#observation)
- [ ] Three-layer model ([Source](../vocabulary/canonical_terms.md#source) → [Entity](../vocabulary/canonical_terms.md#entity) → [Observation](../vocabulary/canonical_terms.md#observation) → [Snapshot](../vocabulary/canonical_terms.md#snapshot)) respected
- [ ] [Reducer](../vocabulary/canonical_terms.md#reducer) determinism maintained
- [ ] Integration with schema registry verified
- [ ] Tests verify store and correction do not edit existing [observations](../vocabulary/canonical_terms.md#observation), lifecycle exceptions, and [entity snapshot](../vocabulary/canonical_terms.md#entity-snapshot) computation
