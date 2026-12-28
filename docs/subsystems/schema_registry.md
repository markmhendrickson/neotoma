# Neotoma Schema Registry — Config-Driven Schema Evolution

**Authoritative Vocabulary:** [`docs/vocabulary/canonical_terms.md`](../vocabulary/canonical_terms.md)

## Scope

This document covers:
- Schema registry table structure
- [Entity schema](../vocabulary/canonical_terms.md#entity-schema) definition format
- [Reducer](../vocabulary/canonical_terms.md#reducer) configuration patterns
- [Entity schema](../vocabulary/canonical_terms.md#entity-schema) versioning and migration
- Active [entity schema](../vocabulary/canonical_terms.md#entity-schema) lookup

This document does NOT cover:
- Database schema details (see `docs/subsystems/schema.md`)
- Automated schema promotion (see `docs/architecture/schema_expansion.md`)
- [Reducer](../vocabulary/canonical_terms.md#reducer) implementation (see `docs/subsystems/reducer.md`)
- User-facing guidance on choosing a merge strategy, "omit don't zero" semantics, and the LWW-default footgun (see `docs/subsystems/conflict_resolution.md`)
## 1. Schema Registry Overview

### 1.1 Purpose

The schema registry enables:
- **Runtime [entity schema](../vocabulary/canonical_terms.md#entity-schema) evolution** without code deployments
- **Config-driven [entity schemas](../vocabulary/canonical_terms.md#entity-schema)** (not hard-coded in code)
- **[Entity schema](../vocabulary/canonical_terms.md#entity-schema) versioning** for backward compatibility
- **Merge policy configuration** per field
- **Deterministic migrations** via manifests
### 1.2 Core Principle

**Core physical DB schema is stable and minimal. All domain-specific [entity schemas](../vocabulary/canonical_terms.md#entity-schema) live in a versioned schema_registry.**
See [`docs/architecture/architectural_decisions.md`](../architecture/architectural_decisions.md) for complete architectural rationale.
## 2. Schema Registry Structure
### 2.1 Database Table
```sql
CREATE TABLE schema_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  schema_definition JSONB NOT NULL,
  reducer_config JSONB NOT NULL,
  active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(entity_type, schema_version)
);
```
See [`docs/subsystems/schema.md`](./schema.md) for complete table definition.
### 2.2 Schema Definition Format
```typescript
interface SchemaDefinition {
  fields: Record<string, FieldDefinition>;
  canonical_name_fields?: Array<string | { composite: string[] }>; // Identity rules
  date_only_identity_digest?: { date_field: string; content_field: string }; // Digest content when the last composite field is date-only
  identity_opt_out?: string;       // e.g. "heuristic_canonical_name"
  store_warnings?: StoreWarningRule[]; // Non-fatal data-quality warnings
  temporal_fields?: TemporalFieldRule[]; // Timeline event emission
  reference_fields?: ReferenceFieldRule[]; // Auto-relationship creation
  content_field?: string;          // Primary long-form body field (document types)
}

interface FieldDefinition {
  type: "string" | "number" | "date" | "boolean" | "array" | "object";
  required?: boolean;
  validator?: string; // Validator function name
  preserveCase?: boolean; // Preserve case for this field during canonicalization
  preserveWhitespace?: boolean; // Preserve exact whitespace, including line endings
  description?: string; // Field description
  converters?: ConverterDefinition[]; // Field type converters
  scoped_safe?: boolean; // Read-only scoped sign-in: value may be returned only when true (default unsafe); true only on string/number/boolean/date, never a reference or internal field; validated at registration
}

interface ConverterDefinition {
  from: "number" | "string" | "boolean" | "array" | "object";
  to: "string" | "number" | "date" | "boolean" | "array" | "object";
  function: string; // Converter function name
  deterministic: boolean; // Must be true for MVP
}
```
**Example:**
```json
{
  "fields": {
    "vendor_name": {
      "type": "string",
      "required": true,
      "description": "Vendor company name"
    },
    "amount_due": {
      "type": "number",
      "required": true,
      "validator": "positive_number"
    },
    "date_issued": {
      "type": "date",
      "required": true,
      "validator": "iso8601_date"
    },
    "created_at": {
      "type": "date",
      "required": false,
      "converters": [
        {
          "from": "number",
          "to": "date",
          "function": "timestamp_nanos_to_iso",
          "deterministic": true
        }
      ]
    }
  }
}
```
### 2.3 Reducer Configuration Format
```typescript
interface ReducerConfig {
  merge_policies: Record<string, MergePolicy>;
}
interface MergePolicy {
  strategy: "last_write" | "highest_priority" | "most_specific" | "merge_array" | "merge_array_by_key";
  tie_breaker?: "observed_at" | "source_priority";
  /** Required when strategy is "merge_array_by_key". Field on each array item
   * that identifies it across observations. See docs/subsystems/reducer.md §3.5. */
  key_field?: string;
}
```
**Example:**
```json
{
  "merge_policies": {
    "vendor_name": {
      "strategy": "highest_priority"
    },
    "amount_due": {
      "strategy": "last_write"
    },
    "status": {
      "strategy": "last_write"
    },
    "aliases": {
      "strategy": "merge_array"
    }
  }
}
```

### 2.4 Field Type Converters

Field type converters enable automatic type conversion when source data doesn't match the schema field type. This allows deterministic transformation of values while preserving the original data in `raw_fragments`.

**Purpose:**
- Handle type mismatches automatically (e.g., numeric timestamps → ISO date strings)
- Maintain zero data loss (original values preserved in `raw_fragments`)
- Enable schema evolution without reprocessing all source data
- Support multiple input formats for the same logical field

**Architecture:**

```
Source Data (numeric timestamp)
  ↓
Field Validation
  ↓
Type Match? → No → Converter Defined? → Yes → Apply Converter
  ↓                                              ↓
  Yes                                   Conversion Successful?
  ↓                                              ↓
Store in observations                            Yes → Store converted value in observations
                                                 ↓
                                                 Store original in raw_fragments
```

**Converter Definition:**

```typescript
interface ConverterDefinition {
  from: "number" | "string" | "boolean" | "array" | "object";
  to: "string" | "number" | "date" | "boolean" | "array" | "object";
  function: string; // Converter function name (must exist in CONVERTER_REGISTRY)
  deterministic: boolean; // Must be true (Neotoma requirement)
}
```

**Available Converters:**

| Converter Function | From Type | To Type | Description |
| --- | --- | --- | --- |
| `timestamp_nanos_to_iso` | `number` | `date` | Convert nanosecond timestamp to ISO 8601 string |
| `timestamp_ms_to_iso` | `number` | `date` | Convert millisecond timestamp to ISO 8601 string |
| `timestamp_s_to_iso` | `number` | `date` | Convert second timestamp to ISO 8601 string |
| `number_to_string` | `number` | `string` | Convert number to string |
| `string_to_number` | `string` | `number` | Parse string to number |
| `boolean_to_string` | `boolean` | `string` | Convert boolean to "true"/"false" |
| `string_to_boolean` | `string` | `boolean` | Parse "true"/"false" to boolean |

**Example: Timestamp Conversion**

```json
{
  "fields": {
    "created_at": {
      "type": "date",
      "required": false,
      "converters": [
        {
          "from": "number",
          "to": "date",
          "function": "timestamp_nanos_to_iso",
          "deterministic": true
        }
      ]
    }
  }
}
```

**Multiple Converters:**

Converters are applied in order. The first successful conversion is used:

```json
{
  "fields": {
    "created_at": {
      "type": "date",
      "required": false,
      "converters": [
        {
          "from": "number",
          "to": "date",
          "function": "timestamp_nanos_to_iso",
          "deterministic": true
        },
        {
          "from": "number",
          "to": "date",
          "function": "timestamp_ms_to_iso",
          "deterministic": true
        },
        {
          "from": "number",
          "to": "date",
          "function": "timestamp_s_to_iso",
          "deterministic": true
        }
      ]
    }
  }
}
```

**Conversion Behavior:**

1. **Type matches directly**: Value stored in observations, no conversion needed
2. **Type doesn't match, no converters**: Value routed to `raw_fragments` as unknown field
3. **Type doesn't match, converter defined**: Converter applied
   - **Success**: Converted value stored in observations, original value stored in `raw_fragments` with `reason: "converted_value_original"`
   - **Failure**: Value routed to `raw_fragments` as unknown field

**Determinism Requirement:**

All converters MUST be deterministic:
- Same input → same output (always)
- No external API calls
- No randomness
- No current timestamp dependencies

**Zero Data Loss:**

Original values are ALWAYS preserved in `raw_fragments`, even after successful conversion. This enables:
- Reprocessing with different converters
- Audit trails of data transformations
- Future schema evolution without data loss

**Implementation:**

Converters are defined in `src/services/field_converters.ts` and registered in `CONVERTER_REGISTRY`. All converters are validated during schema registration.

## 3. Schema Versioning
### 3.1 Version Format
Schema versions use semantic versioning (major.minor.patch):
- `1.0.0` — Initial version
- `1.1.0` — Minor version: Additive changes (new optional fields, new converters) - backward compatible
- `1.1.1` — Patch version: Non-functional changes (documentation, formatting)
- `2.0.0` — Major version: Breaking changes (removing fields, changing types, making fields required)

**Version Increment Rules:**
- **Major (X.0.0)**: Breaking changes that require migration
  - Removing fields
  - Changing field types (not just adding converters)
  - Changing field from optional to required
  - Removing converters
- **Minor (x.Y.0)**: Additive, backward-compatible changes
  - Adding new optional fields
  - Adding converters to existing fields
  - Changing reducer strategies (non-breaking)
- **Patch (x.y.Z)**: Non-functional changes
  - Documentation updates
  - Formatting changes
  - No schema structure changes

**Backward Compatibility:**
- Old schema versions (e.g., `1.0.0`) remain readable
- Observations store their `schema_version` at creation time (immutable)
- Snapshots are computed using the active schema, which can read observations from any version
- Reducers handle missing fields gracefully (optional fields may be absent in old observations)
### 3.2 Active Schema
Only one active schema version per entity_type per scope at a time (one global row, plus at most one user-scoped row per user; see §4.4 for how a reader resolves between them):
```sql
SELECT * FROM schema_registry
WHERE entity_type = 'invoice'
  AND active = true;
```
**Active-schema lookup cache:**
A running server keeps active-schema lookups in memory (`src/repositories/db/schema_registry_cache.ts`), keyed by scope and, for a user-scoped lookup, by user, so one user's schema never answers another user's lookup. A schema change made through the server is visible to the next lookup at once. A change made by another process on the same database file, such as `neotoma access set` from the CLI, is visible within about 250 ms. Set `NEOTOMA_SCHEMA_REGISTRY_CACHE_CHECK_MS=0` to re-check on every lookup, or `NEOTOMA_SCHEMA_REGISTRY_CACHE=off` to disable the cache (see [configuration](../operations/configuration.md)). Reads inside a schema change, or inside a transaction that has written `schema_registry`, always go to the database.
**Public Schema Snapshots:**
Schema snapshots are automatically exported to [`docs/subsystems/schema_snapshots/`](./schema_snapshots/) whenever schemas are registered, activated, or deactivated. The export runs asynchronously in the background and does not block schema operations.
You can also manually export all schemas:
```bash
npm run schema:export
```
This creates versioned JSON files (e.g., `invoice/v1.0.json`) containing complete schema definitions and reducer configs. See the [schema snapshots README](./schema_snapshots/README.md) for details.
### 3.3 Schema Migration and Breaking Changes

**How Breaking Changes Work with Existing Data:**

Neotoma's immutable observation model enables breaking schema changes without data loss:

1. **Observations are Immutable**: Each observation stores its `schema_version` at creation time and never changes
2. **Multiple Versions Coexist**: Old observations (e.g., `schema_version: "1.0.0"`) and new observations (e.g., `schema_version: "2.0.0"`) can exist simultaneously
3. **Snapshots Use Active Schema**: Entity snapshots are computed using the active schema, which must handle missing fields from old observations
4. **Backward Compatibility**: The active schema must be able to read observations from all previous versions

**Migration Process for Breaking Changes:**

1. **Register new schema version** (e.g., `2.0.0`) in registry
2. **Ensure backward compatibility**: New schema must handle missing fields from old observations
3. **Set new version as active** (deactivates old version)
4. **New observations** automatically use new schema version
5. **Old observations remain unchanged** (immutable)
6. **Snapshots recomputed** using new schema (handles missing fields gracefully)

**Reconciliation Example:**

See [`docs/examples/schema_breaking_change_reconciliation.md`](../examples/schema_breaking_change_reconciliation.md) for a detailed example showing how an entity snapshot is reconciled when a breaking change removes a field.

**Key Reconciliation Behavior:**

- **Reducer collects fields from observations**, not from the schema
- If a field exists in any observation (even from old schema), it can appear in the snapshot
- Removed fields from schema don't prevent them from appearing in snapshots
- Fields without merge policies use default `"last_write"` strategy
- Old observations keep their original `schema_version` (immutable)
- Snapshot's `schema_version` reflects the active schema used for computation

**Example: Removing a Field (Breaking Change)**

See [`docs/examples/schema_breaking_change_reconciliation.md`](../examples/schema_breaking_change_reconciliation.md) for a complete example.

**Key Behavior:**
- Reducer collects fields from **all observations**, not just the schema
- If `old_field` exists in old observations, it will still appear in the snapshot
- Removed fields use default merge policy (`last_write`)
- Old observations keep their original `schema_version` (immutable)

**Migration Process for Non-Breaking Changes:**

1. Register new schema version (e.g., `1.1.0` for minor, `1.0.1` for patch)
2. Set new version as active
3. New observations automatically use new schema
4. Optionally backfill historical data via `migrate_existing=true` (moves raw_fragments to observations)
5. Snapshots recomputed (new fields appear in snapshots)
**Example:**
```typescript
async function migrateSchema(
  entityType: string,
  fromVersion: string,
  toVersion: string
): Promise<void> {
  // 1. Register new schema
  await schemaRegistry.register({
    entity_type: entityType,
    schema_version: toVersion,
    schema_definition: newSchema,
    reducer_config: newReducerConfig,
  });
  // 2. Deactivate old version, activate new
  await schemaRegistry.deactivate(entityType, fromVersion);
  await schemaRegistry.activate(entityType, toVersion);
  // 3. Recompute snapshots (lazy or immediate)
  const entities = await getEntitiesByType(entityType);
  for (const entity of entities) {
    await reducerEngine.computeSnapshot(entity.id);
  }
}
```
## 4. Schema Registry Service
### 4.1 Service Interface
```typescript
class SchemaRegistry {
  async register(config: {
    entity_type: string;
    schema_version: string;
    schema_definition: SchemaDefinition;
    reducer_config: ReducerConfig;
  }): Promise<void>;
  async loadActiveSchema(entityType: string): Promise<Schema>;
  async activate(entityType: string, version: string): Promise<void>;
  async deactivate(entityType: string, version: string): Promise<void>;
  async migrateSchema(
    entityType: string,
    fromVersion: string,
    toVersion: string
  ): Promise<void>;
}
```
### 4.2 Schema Validation
Schemas MUST be validated before registration:
- Field definitions must be valid
- Merge policies must reference valid fields
- Schema version must be unique per entity_type
- `content_field` (if present) must be a non-empty string that names an existing field on the schema
- `date_only_identity_digest` (if present) must name a declared date field at the end of a composite identity rule and a declared string content field

### 4.2a Store Warnings (`store_warnings` and `content_field`)

Two mechanisms emit non-fatal `store_warnings[]` entries on a successful `/store` response:

**1. `store_warnings` rules** — an array of identity-quality rules declared on the schema. Each rule fires when the observation omits all of the named fields:

```json
"store_warnings": [
  {
    "code": "MISSING_IDENTITY_FIELDS",
    "message": "Stored without any feedback source identity field.",
    "condition": { "missing_all_of": ["github_url", "conversation_id", "session_id"] }
  }
]
```

**2. `content_field` declaration** — marks a schema as a document type. When declared, the store path emits `MISSING_CONTENT_FIELD` if the stored observation omits or empties the named field:

```json
"content_field": "body"
```

Both codes are stable, agent-pattern-matchable identifiers. See `docs/reference/error_codes.md` § Store Warnings for the full code catalog.

When `updateSchemaIncremental` removes the field that `content_field` references, `content_field` is automatically dropped from the preserved definition and a warning is logged. The caller does not receive an error — the write succeeds — but the `MISSING_CONTENT_FIELD` warning will no longer fire for that schema.

### 4.3 Incremental Schema Updates

The schema registry supports incremental schema updates without full schema replacement, including both adding and removing fields:

```typescript
class SchemaRegistry {
  async updateSchemaIncremental(options: {
    entity_type: string;
    fields_to_add?: Array<{
      field_name: string;
      field_type: 'string' | 'number' | 'date' | 'boolean' | 'array' | 'object';
      required?: boolean;
      reducer_strategy?: 'last_write' | 'highest_priority' | 'most_specific' | 'merge_array';
    }>;
    fields_to_remove?: string[]; // Field names to remove from schema
    schema_version?: string; // Auto-increments if not provided
    user_specific?: boolean; // Explicit scope override; omit to write to the resolved scope
    user_id?: string; // The caller; scopes the read and any user-scoped write
    activate?: boolean; // Default: true - activate immediately
    migrate_existing?: boolean; // Default: false - only for historical data backfill
    force?: boolean; // Bypass the entity-type naming guards for this call only
  }): Promise<SchemaRegistryEntry & {
    migration_result?: { migrated_count: number; skipped: SkippedMigrationGroup[] };
  }>;
}
```

**Write scope agrees with read scope (#2374):** the update reads the current
schema with the §4.4 resolution order and writes the new version to the scope
of the row it read, so a call can never leave a second active row in the
other scope unless the caller explicitly asks for that scope (`user_specific:
true` creating an override on purpose).

- `user_specific` omitted: read user-first with global fallback; write to the
  scope of the row read (the caller's override if one exists, else global).
- `user_specific: true`: read user-first with global fallback; write a
  user-scoped version for the caller (creating the override from global if
  none exists).
- `user_specific: false`: read the global row only; write a global version.
  The new global version extends the current global schema, never the
  caller's override. Promoting user fields to global is schema
  reconciliation (§4.4), not a side effect of an update. If the type has no
  global registry row and no code-defined baseline, but does have a
  user-scoped schema, the call returns `ERR_SCHEMA_SCOPE_MISMATCH`. (With a
  code-defined baseline, the update extends that baseline as the first global
  row.)

The response reports the scope actually written (`scope`, plus `user_id` when
user-scoped). With `migrate_existing`, `migrated_existing` is true only when at
least one fragment was promoted, and `migration_result.skipped` names every
fragment group that did not promote and why.

**Key Features:**
- **Add fields without full replacement**: Merge new fields with existing schema
- **Remove fields with data preservation**: Removed fields are excluded from snapshots via reducer schema-projection filtering, but all observation data is preserved. Re-adding a field restores its data in snapshots.
- **Immediate application**: New schema applies to all new data immediately after activation
- **Optional migration**: Backfill historical data only if needed (not required for new data)
- **Semantic versioning**: Automatically increments version based on change type:
  - `1.0.0` → `1.1.0` (adding optional field - minor)
  - `1.1.0` → `1.1.1` (patch change)
  - `1.1.1` → `2.0.0` (removing fields - major)

**Example Workflow (adding fields):**
1. Store data with unknown fields → fields go to `raw_fragments`
2. Analyze `raw_fragments` to identify candidates
3. Call `updateSchemaIncremental` to add approved fields
4. New data automatically uses updated schema (no migration needed)
5. Optionally backfill historical data via `migrate_existing=true`

**Example Workflow (removing fields):**
1. Identify noisy or inappropriate fields accumulated via auto-enhancement or early inference
2. Call `updateSchemaIncremental` with `fields_to_remove` to prune them
3. Major version bump is created automatically
4. Snapshots recomputed without the removed fields
5. Observation data retained; fields can be restored by re-adding them

### 4.4 User-Specific Schemas

The schema registry supports both global and user-specific schemas:

**Database Schema Extension:**
```sql
ALTER TABLE schema_registry 
ADD COLUMN user_id UUID REFERENCES auth.users(id),
ADD COLUMN scope TEXT DEFAULT 'global' CHECK (scope IN ('global', 'user'));
```

**Schema Resolution:**
```typescript
class SchemaRegistry {
  async loadActiveSchema(
    entityType: string,
    userId?: string
  ): Promise<SchemaRegistryEntry | null> {
    // 1. Try user-specific schema first (if userId provided)
    if (userId) {
      const userSchema = await this.loadUserSpecificSchema(entityType, userId);
      if (userSchema) return userSchema;
    }
    
    // 2. Fall back to global schema
    return await this.loadGlobalSchema(entityType);
  }
}
```

**Use Cases:**
- **User customizations**: Users can extend schemas with custom fields for their data
- **Experimentation**: Test new schemas without affecting other users
- **Schema reconciliation**: Successful user-specific fields can be promoted to global schemas
- **Multi-tenancy**: Different users can have different schema requirements

**Schema Reconciliation:**

User-specific schemas can be promoted to global schemas when patterns emerge:

```typescript
interface ReconciliationCriteria {
  min_users_with_field: number;     // e.g., 3+ users
  min_usage_frequency: number;       // e.g., 50+ entities per user
  type_consistency: number;          // e.g., 90%+ same type across users
  confidence_threshold: number;      // e.g., 0.8
}
```

When a field appears in multiple user-specific schemas with consistent types and high usage, it can be promoted to the global schema, making it available to all users.

### 4.5 Auto-Enhancement

The schema registry supports automatic schema enhancement based on `raw_fragments` analysis:

**Auto-Enhancement Workflow:**
1. Unknown fields are stored in `raw_fragments` (preservation layer)
2. System analyzes frequency, type consistency, source diversity
3. High-confidence fields (95%+ type consistency, 2+ sources, 3+ occurrences) are automatically promoted
4. Schema is updated and activated immediately
5. New data automatically uses updated schema

**Configuration:**
```typescript
interface AutoEnhancementConfig {
  enabled: boolean;                 // Master switch
  threshold: 1 | 2 | 3 | 'pattern'; // Occurrences before auto-enhance
  min_confidence: number;           // 0-1, minimum confidence
  auto_enhance_high_confidence: boolean;
  user_specific_aggressive: boolean; // More aggressive for user data
  global_conservative: boolean;      // More conservative for global schemas
}
```

**Risk Mitigation:**
- **Field blacklist**: Prevent noise fields (_test*, *_debug, etc.)
- **Field name validation**: Reject suspicious patterns
- **Type validation**: Multi-pass type detection with conservative fallbacks
- **Source diversity**: Require 2+ different sources
- **Idempotency**: Prevent duplicate enhancements
- **Database locking**: Prevent race conditions

## 5. Integration with Observations
### 5.1 Observation Schema Reference
Observations reference schema version:
```typescript
interface Observation {
  entity_type: string;
  schema_version: string; // References schema_registry
  fields: Record<string, any>; // Must match schema_definition
}
```
### 5.2 Deterministic Replay
Schema version enables deterministic replay:
- Same observation + same schema version → same snapshot
- Schema changes don't affect historical observations
- Historical snapshots can be recomputed with original schema
## 6. Integration with Reducers
### 6.1 Reducer Configuration
Reducers load merge policies from schema registry:
```typescript
async function computeSnapshot(entityId: string): Promise<EntitySnapshot> {
  const observations = await observationRepo.findByEntity(entityId);
  const schema = await schemaRegistry.loadActiveSchema(
    observations[0].entity_type
  );
  // Use merge policies from schema registry
  const snapshot = {};
  for (const [field, policy] of Object.entries(
    schema.reducer_config.merge_policies
  )) {
    const { value } = mergeField(field, observations, policy);
    snapshot[field] = value;
  }
  return snapshot;
}
```
## Agent Instructions
### When to Load This Document
Load `docs/subsystems/schema_registry.md` when:
- Implementing schema registry service
- Configuring merge policies
- Managing schema versions
- Performing schema migrations
### Constraints Agents Must Enforce
1. **Schemas MUST be versioned** (no unversioned schemas)
2. **Only one active schema per entity_type per scope** (version switching required within a scope)
3. **Schema changes MUST be versioned** (additive changes = minor bump, field removal = major bump)
4. **Merge policies MUST be configured** (no ad-hoc merge logic)
5. **At least one field MUST remain** after removal (cannot remove all fields)
### Forbidden Patterns
- ❌ Unversioned schemas
- ❌ Multiple active schemas per entity_type within the same scope
- ❌ Unversioned schema changes (all changes must go through `updateSchemaIncremental` or `register`)
- ❌ Ad-hoc merge policies (must use schema registry)
- ❌ Removing all fields from a schema
### Validation Checklist
- [ ] Schemas are versioned (semantic versioning)
- [ ] Only one active schema per entity_type per scope
- [ ] Schema changes are versioned (minor for additions, major for removals)
- [ ] Merge policies configured for all fields
- [ ] Schema registry integrated with observation creation
- [ ] Schema registry integrated with reducer execution
- [ ] Reducer uses schema-projection filtering (only schema-defined fields appear in snapshots)
- [ ] Tests verify schema versioning, migration, and field removal
- [ ] Documentation updated for new schema versions

## Audio transcription contract

The built-in `transcription` 2.0.0 declaration retains historical field names and optionality, corrects `file_size_bytes` to a number, and declares capture and transcription provenance. `audio_content_sha256` identifies the input bytes; it is not the transcription entity identity. A recording can have multiple derivations. Source storage remains authoritative for bytes and content hash; observation `source_id` links derived fields to that source. Do not add an ingestion-success field to the transcription.

New ingestion clients must verify `audio_content_sha256`, `original_source_file`, `capture_method`, `transcription_engine`, `consent_basis`, `transcription_text`, and `file_size_bytes` after storage, plus the requested source linkage. `consent_basis: "unknown"` records absent attestation and grants no capture authorization. Historical records may omit these fields.

String fields can declare `preserveCase: true` and `preserveWhitespace: true` to retain exact transcript text and source names. Without `preserveWhitespace`, existing normalization remains unchanged. This metadata governs new observations only; activating a schema never rewrites historical observations. Lost historical text cannot be recovered from a normalized snapshot alone.

The declaration is available from `ENTITY_SCHEMAS.transcription` in `src/services/schema_definitions.ts`. Existing installations must inspect the effective global and user-specific registrations before registering a new version through the existing registry API. Preserve custom fields, reducers and identity declarations when merging an instance's schema. Code deployment alone does not establish that an active custom schema is compatible. Production registration, activation and any historical recovery are separate reviewed operations; this change performs none.
