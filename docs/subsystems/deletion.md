# Deletion Subsystem

_(Subsystem documentation: soft deletion and proposed hard erasure)_

---

## Purpose

Current public entity and relationship deletion adds observations that hide data from the covered current reads below; other reads can still return it ([#2010](https://github.com/markmhendrickson/neotoma/issues/2010)). It does not erase the stored data. The two-tier GDPR erasure workflow below is a design, not a callable capability: `src/services/gdpr_deletion.ts` and `deletion_monitor.ts` exist, but the current SQLite schema has no `deletion_requests` table, and no public API, MCP tool, or CLI command calls the hard-delete service. Its cryptographic-erasure function changes observation fields in place and only logs that the key was deleted. Do not use it as evidence of irretrievable erasure. The code work is tracked in [#1871](https://github.com/markmhendrickson/neotoma/issues/1871).

The proposed two-tier approach is:

1. **Soft Deletion**: Deletion observations that mark data as deleted
2. **Hard Deletion (not operational)**: Cryptographic erasure or physical deletion for irretrievable data removal

---

## Scope

This document covers:

- Soft deletion via deletion observations
- Proposed hard deletion via cryptographic erasure and physical deletion
- Proposed deletion request tracking and deadline monitoring
- GDPR requirements and proposed timelines
- Integration with observation-snapshot architecture

This document does NOT cover:

- Backup deletion procedures (see `docs/operations/backup_management.md`)
- Data retention policies (see `docs/legal/data_retention.md`)
- User account deletion (separate from data deletion)

---

## Entity lifecycle authority phase

Entity visibility has an explicit compatibility boundary. Before the owned local lifecycle migration, the legacy priority-based entity behavior below remains in use. Deploying software does not migrate a database or activate the new selector.

After the explicit migration, three internal observation columns identify a server-authored decision: `entity_lifecycle_kind`, `entity_lifecycle_sequence`, and `entity_lifecycle_target_id`. A serialized native transaction appends the next sequence, recomputes current factual state and commits derived effects together. Current visibility uses the greatest validated sequence for the canonical owner, type and immutable target. Ordinary `_deleted` fields and priorities cannot delete or restore an entity. Relationship lifecycle behavior remains separate.

The migration records a sequence-zero compatibility baseline, an immutable cutover identity and a count/digest-bound relation of captured legacy observation IDs. It preserves original observations and records their observed legacy visibility without claiming they were authenticated actions. A baseline alone cannot create a factual snapshot. Old prepared observation counts may become stale and must fail their existing preconditions. Migration failure rolls back baseline, membership and materialization together.

Historical reads keep the existing independent `at` observation-time (`observed_at`) and `at_ingested` recorded-ingestion bounds; both use AND. The latest eligible authority sequence decides visibility. When no authority is eligible, only time-filtered captured legacy members supply the legacy fallback. A backdated ordinary row can supply facts but cannot invent captured lifecycle history. Incomplete acquisition or corrupted metadata refuses the read.

For a deleted entity, the owner-scoped observation audit through `POST /observations/query`, entity-filtered `GET /observations`, and the MCP entity-observations resource returns only lifecycle receipts (delete and restore observations with `entity_lifecycle_kind` set). Earlier field-value observations are hidden, and `total` counts only the returned lifecycle rows. Live entities retain their full audit; REST and MCP `list_observations` return not found for a deleted entity.

For `retrieve_related_entities`, current deletion visibility is checked before either historical cutoff. A record deleted after the requested cutoff remains hidden from `at` and `at_ingested` traversal, including as a relationship endpoint; the cutoff cannot restore access to its content. `retrieve_graph_neighborhood` currently has no historical cutoff parameter and uses current visibility.

The existing HTTP, MCP and CLI arguments are preserved. Public entity actions do not acquire a timestamp, idempotency key or conditional rollback parameter from this implementation. The native service's existing timestamp remains an internal argument. Each accepted absent-key action is a separate request; restoration exposes current facts rather than reconstructing a past beforeimage. Raw-row ingestion refuses caller authority, while field lookalikes remain ordinary data.

This is software and owned synthetic migration preparation. Runtime migration, complete backup adoption, prepared hidden rollback, writer exclusion, grants and physical legal erasure require their separate established controls. Hiding current data is not physical erasure.

## Architecture Overview

### Two-Tier Deletion Approach

**Tier 1: Soft Deletion (current)**

- Adds a deletion observation without removing stored facts.
- Uses the legacy priority rule before lifecycle cutover and the recorded authority sequence after cutover.
- Hides a deleted entity from snapshot and entity-list reads. The covered current reads are MCP and REST `list_observations`, `retrieve_related_entities`, `retrieve_graph_neighborhood`, and `list_relationships`; MCP entity observation and relationship resources and relationship collection resources; REST `GET /observations`, `POST /observations/query`, `GET /relationships`, `GET /entities/:id/relationships`, and `GET /sources/:id/relationships`. Relationship and graph reads omit edges touching a deleted endpoint. `list_observations` returns not found for a deleted owned entity, matching the snapshot reader.
- Timeline and search reads and Inspector conversation views are not covered by this visibility sweep; follow-up work remains under issue #2010. Soft deletion is not erasure.

**Proposed tier 2: Hard Deletion (not operational)**

- **Cryptographic Erasure**: A proposed design to make data irretrievable by deleting an encryption key; the current function does not implement a verifiable key-deletion workflow.
- **Physical Deletion**: Delete observations and snapshots after legal retention periods expire (removes stored history)

### GDPR Requirements

**When Hard Deletion is Required:**

GDPR Article 17 requires data to be "erased" and "irretrievable" when:

1. Data no longer necessary for original purpose
2. Consent withdrawn (no other legal basis)
3. User objects to processing (no overriding legitimate grounds)
4. Unlawful processing
5. Legal obligation requires erasure

**Timeline Requirements:**

- **Standard**: 30 days from request
- **Extended**: Up to 90 days for complex requests (must notify user within first month)
- **Immediate**: Soft deletion should happen within hours
- **Backup deletion**: Within 30-day backup retention period

---

## Data Models

### Legacy pre-cutover deletion observation schema

Deletion observations use the existing `observations` table:

```typescript
{
  id: string; // Deterministic hash based on entity_id + deletion timestamp
  entity_id: string;
  entity_type: string;
  schema_version: "1.0";
  source_id: null; // No source for deletion observations
  observed_at: string; // Deletion timestamp
  source_priority: 1000; // Highest priority
  fields: {
    _deleted: true;
    deleted_at: string;
    deleted_by: string;
    deletion_reason?: string;
  };
  user_id: string;
}
```

### Deletion Request Schema

The proposed deletion request model uses a `deletion_requests` table, which is absent from the current SQLite schema:

```typescript
{
  id: string;
  user_id: string;
  entity_id?: string; // If deleting specific entity
  relationship_id?: string; // If deleting specific relationship
  deletion_type: "entity" | "relationship" | "user_data_complete";
  status: "pending" | "in_progress" | "completed" | "rejected" | "extended";

  // Timestamps
  requested_at: string;
  soft_deleted_at?: string;
  hard_deleted_at?: string;
  completed_at?: string;
  deadline: string; // GDPR deadline (30 days default)
  backup_deletion_deadline?: string;

  // Request details
  reason?: string;
  legal_basis?: "user_request" | "consent_withdrawal" | "unlawful_processing" | "legal_obligation" | "user_objection";
  requester_email?: string;
  requester_verified: boolean;

  // Deletion method
  deletion_method?: "soft_only" | "cryptographic_erasure" | "physical_deletion";
  encryption_key_deleted_at?: string;

  // Retention period (for legal obligations)
  retention_period_days?: number;
  retention_reason?: string;

  // Extension tracking
  extension_granted: boolean;
  extension_reason?: string;
  extension_granted_at?: string;
  original_deadline?: string;
}
```

---

## Deletion Flows

### Flow 1: Entity Soft Deletion

```mermaid
%%{init: {'theme':'neutral'}}%%
graph TD
 A[User requests deletion] --> B[Create deletion observation]
 B --> C[Set _deleted: true]
 B --> D[Set source_priority: 1000]
 C --> E[Reducer checks deletion flag]
 E --> F{Is _deleted: true?}
 F -->|Yes| G[Return null snapshot]
 F -->|No| H[Compute snapshot normally]
 G --> I[Entity filtered from queries]
```

### Re-storing a Deleted Entity

If an agent (or user) stores or updates an entity that was previously soft-deleted:

1. **Store succeeds**: A new observation is written with normal `source_priority` (e.g. 100 for store, 0 for interpretation).
2. **Deletion still wins**: The deletion observation has `source_priority: 1000`. Snapshot and queries sort by priority then time; the deletion observation remains the highest-priority observation, so the entity is still treated as deleted.
3. **Effect**: The new data is stored as a further observation, and the entity does not reappear in default queries, and `getEntityById` returns null. There is no automatic "revive" from a later store.

**To restore the entity**, use the explicit restore action (see Flow 1b below).

### Flow 1b: Entity Restoration

```mermaid
%%{init: {'theme':'neutral'}}%%
graph TD
 A[User/agent requests restoration] --> B[Create restoration observation]
 B --> C[Set _deleted: false]
 B --> D[Set source_priority: 1001]
 C --> E[Reducer checks highest priority]
 E --> F{Is _deleted: true?}
 F -->|No priority 1001 wins| G[Compute snapshot normally]
 F -->|Yes priority 1000| H[Return null snapshot]
 G --> I[Entity visible in queries again]
```

**Restoration observation schema:**

```typescript
{
  entity_id: "ent_123",
  source_priority: 1001,  // Higher than deletion (1000)
  fields: {
    _deleted: false,
    restored_at: "2026-02-11T...",
    restored_by: "user_xyz",
    restoration_reason?: "User requested reinstatement"
  }
}
```

**MCP actions:**

- `restore_entity({ entity_id, entity_type, reason?, user_id? })`
- `restore_relationship({ relationship_type, source_entity_id, target_entity_id, reason?, user_id? })`

### Flow 1c: Relationship Deletion and Discovery (#277)

Relationship deletion differs from entity deletion in its addressing: `delete_relationship` is keyed by the `(relationship_type, source_entity_id, target_entity_id)` triple, not an opaque ID. A caller that knows only the two entities cannot supply the type directly.

- **Discovery-before-delete is required.** `delete_relationship` verifies a live (non-deleted) edge matches the supplied triple via `relationshipsService.getRelationshipSnapshot` before writing the deletion observation. A triple that matches no live edge returns `404 RESOURCE_NOT_FOUND` with a structured `details.hint` steering the caller to `list_relationships` (passing `source_entity_id` + `target_entity_id`) for `relationship_type` discovery. This replaces the prior silent no-op, which wrote a deletion observation for an edge that never existed and returned `200` — a violation of _Explicit Over Implicit_ (`product_principles.md` § 10.2).
- **`list_relationships` excludes soft-deleted edges by default.** Because the snapshot row persists after deletion (deletion is an observation, never an in-place mutation), `list_relationships` filters rows whose highest-priority observation is a deletion. Without this, a caller following the documented discovery-then-delete flow would re-encounter a just-deleted edge and re-delete it into the new `404`. Pass `include_deleted: true` to surface soft-deleted edges for audit. The filter is implemented once (`relationshipsService.filterDeletedRelationships`) and shared by every relationship read path. See `relationships.md` § 6.6.

### Flow 2: Proposed GDPR Hard Deletion Workflow (not operational)

```mermaid
%%{init: {'theme':'neutral'}}%%
graph TD
 A[Create deletion request] --> B[Calculate deadline 30 days]
 B --> C[Soft delete entity]
 C --> D{Retention period?}
 D -->|Yes| E[Wait for retention expiration]
 D -->|No| F{Deletion method?}
 F -->|Cryptographic erasure| G[Encrypt observations]
 G --> H[Delete encryption key]
 H --> I[Data irretrievable]
 F -->|Physical deletion| J[Delete observations]
 J --> K[Delete snapshots]
 K --> L[Stored history removed]
 E --> M[Monitor retention expiration]
 M --> F
 I --> N[Mark completed]
 L --> N
```

### Flow 3: Proposed Deadline Monitoring (not operational)

```mermaid
%%{init: {'theme':'neutral'}}%%
graph TD
 A[Daily cron job] --> B[Check deletion requests]
 B --> C{Approaching deadline?}
 C -->|Within 7 days| D[Generate alert]
 C -->|No| E[Check next request]
 B --> F{Overdue?}
 F -->|Yes| G[Auto-process or escalate]
 F -->|No| E
 G --> H[Process deletion]
 H --> I[Mark completed]
 E --> J[Check retention expirations]
 J --> K{Retention expired?}
 K -->|Yes| L[Trigger hard deletion]
 K -->|No| M[Wait]
```

---

## API Reference

### Soft Deletion

```typescript
// Soft delete entity
import { softDeleteEntity } from "./services/deletion.js";

await softDeleteEntity(
  entityId: string,
  entityType: string,
  userId: string,
  reason?: string,
  timestamp?: string
);

// Soft delete relationship
import { softDeleteRelationship } from "./services/deletion.js";

await softDeleteRelationship(
  relationshipId: string,
  sourceEntityId: string,
  targetEntityId: string,
  relationshipType: string,
  userId: string,
  reason?: string,
  timestamp?: string
);

// Check if entity is deleted
import { isEntityDeleted } from "./services/deletion.js";

const deleted = await isEntityDeleted(entityId, userId);
```

### Hard Deletion Service Exports (not a callable product path)

`src/services/gdpr_deletion.ts` exports `createDeletionRequest`, `processDeletionRequest`, `cryptographicErasure`, and `physicalDeletion`. They are not wired to public actions. Request creation cannot work without the missing table, and the erasure functions do not establish verified erasure. Do not invoke them to fulfill an erasure request.

### Deadline Monitor Exports (not scheduled)

`src/services/deletion_monitor.ts` exports `checkDeletionDeadlines`, `processOverdueRequests`, and `dailyCronJob`. The current product does not schedule them, and they depend on the absent request table.

---

## Integration with Reducers and Queries

### Observation Reducer

The observation reducer checks for deletion observations and returns `null` if the highest priority observation has `_deleted: true`:

```typescript
// src/reducers/observation_reducer.ts

async computeSnapshot(
  entityId: string,
  observations: Observation[]
): Promise<EntitySnapshot | null> {
  // Sort observations first
  const sortedObservations = this.sortObservations(observations);

  // Check if entity is deleted (highest priority observation with _deleted: true)
  const highestPriorityObs = [...sortedObservations].sort((a, b) => {
    if (b.source_priority !== a.source_priority) {
      return b.source_priority - a.source_priority;
    }
    return new Date(b.observed_at).getTime() - new Date(a.observed_at).getTime();
  })[0];

  if (highestPriorityObs.fields._deleted === true) {
    return null; // Entity is deleted
  }

  // Continue with snapshot computation...
}
```

### Entity Queries

Entity queries filter deleted entities by default:

```typescript
// src/services/entity_queries.ts

async queryEntities(
  options: {
    includeDeleted?: boolean; // Default false
    // ...
  }
): Promise<EntityWithProvenance[]> {
  // Fetch entities...

  if (!includeDeleted) {
    // Check for deletion observations
    // Filter out entities with highest priority _deleted: true
  }

  return filteredEntities;
}
```

---

## GDPR Compliance Summary

**What GDPR Requires:**

- Data must be "erased" (removed from active processing)
- Data must be "irretrievable" (cannot be recovered)

**Current implementation:** Soft deletion hides entities from snapshot and entity-list reads but not yet from every read ([#2010](https://github.com/markmhendrickson/neotoma/issues/2010)), and stored observations remain. It is not permanent erasure and does not by itself satisfy an erasure request. The hard-delete and deadline functions are incomplete and unavailable through the public surfaces; no GDPR compliance or completed erasure follows from invoking soft deletion.

**Proposed implementation:** Add a supported, verifiable hard-erasure workflow with request tracking and retention handling. Until then, handle erasure obligations outside this software path.

---

## Testing Requirements

### Unit Tests

- Deletion observation creation with various scenarios
- Reducer exclusion of deleted entities
- Query filtering for deleted items
- Relationship deletion
- Deadline monitoring logic

### Integration Tests

- Complete soft deletion workflow
- Proposed cryptographic erasure workflow once implemented
- Proposed legal obligation retention period handling
- Proposed deadline monitoring and alerts
- Proposed extension handling

---

## Agent Instructions

### When to Load This Document

Load this document when:

- Implementing deletion features
- Handling GDPR deletion requests
- Modifying observation reducer or entity queries
- Working with deletion monitoring
- Reviewing GDPR compliance

### Required Co-Loaded Documents

- `docs/foundation/philosophy.md` — Immutability principles
- `docs/subsystems/observation_architecture.md` — Observation model
- `docs/legal/compliance.md` — GDPR compliance procedures

### Constraints Agents Must Enforce

1. **Soft deletion MUST use deletion observations** (no database deletions)
2. **Entity visibility MUST use the recorded phase**: pre-cutover legacy priority behavior; post-cutover validated server authority sequence. Relationship behavior is separate.
3. **Reducers MUST return null for deleted entities** (not empty snapshot)
4. **Queries MUST filter deleted items by default** (require explicit includeDeleted flag)
5. **Do not claim GDPR deadlines are automatically tracked** by the current software.
6. **Do not claim cryptographic erasure is complete** from the current function's log message.
7. **Do not claim physical deletion is available** as a supported public request path.

### Forbidden Patterns

- Deleting observations directly (use soft deletion)
- Modifying `_deleted` field after creation (record a new observation instead)
- Skipping deletion observation check in reducers
- Returning deleted entities from queries without explicit flag
- Extending deadlines beyond 90 days (GDPR limit)
- Using physical deletion without retention period justification

### Validation Checklist

- [ ] Soft deletion creates deletion observation with `_deleted: true`
- [ ] Entity action uses the phase-appropriate visibility selector and preserves the original public arguments
- [ ] Reducer returns null for deleted entities
- [ ] Queries filter deleted items by default
- [ ] Hard erasure and deadline tracking described as proposed until implemented and verified
- [ ] Soft deletion not represented as irreversible erasure

---

## References

- **Original Proposal**: `docs/proposals/gdpr-compliance-with-immutability.md`
- **Legal Compliance**: `docs/legal/compliance.md`
- **Observation Architecture**: `docs/subsystems/observation_architecture.md`
- **Immutability Philosophy**: `docs/foundation/philosophy.md`
- **GDPR Article 17**: https://gdpr-info.eu/art-17-gdpr/
