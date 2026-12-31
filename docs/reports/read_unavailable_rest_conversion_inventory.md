# REST read error conversion inventory

This inventory covers entity by ID, entity query and count, identifier lookup,
snapshot, related entities, relationship lists, observation lists and queries,
field provenance, bearer lookup, and scoped credential admission. A query error
with `code: READ_UNAVAILABLE` must retain that classification even when its
message does not describe a timeout. A plain error with the database timeout
wording must also retain it.

| File | Function or route | Conversion sites (line at inventory) | Kind |
| --- | --- | --- | --- |
| `src/actions.ts` | REST auth middleware | 5574, 5934 | response |
| `src/actions.ts` | `handleApiError` | 6181 | response |
| `src/actions.ts` | `runEntitiesQuery` | 6377, 6462 | response |
| `src/actions.ts` | entity by ID | 6656, 6671 | response |
| `src/actions.ts` | entity observations | 6939, 6957, 6968 | response, re-throw |
| `src/actions.ts` | entity relationships | 6999, 7037, 7050, 7074, 7125, 7171 | response, re-throw, swallow |
| `src/actions.ts` | relationship attribution helper | 7442 | swallow |
| `src/actions.ts` | relationships list | 7535, 7554, 7596 | re-throw, swallow, response |
| `src/actions.ts` | observations list and query | 9023, 9035, 11793 | re-throw, response |
| `src/actions.ts` | snapshot, observations, provenance and related entity POST routes | 11962–12137 | response, re-throw |
| `src/shared/action_handlers/entity_identifier_handler.ts` | identifier lookup | 201, 266, 278, 380, 393 | re-throw, wrap |
| `src/shared/action_handlers/entity_handlers.ts` | lexical query, count, diagnostics | 320, 347, 634, 956–1105, 1580 | re-throw, wrap, swallow |
| `src/shared/action_handlers/exact_identity_read.ts` | `readExactIdentity` | 85 | swallow (intentional: answers `unproved`) |
| `src/services/entity_queries.ts` | `queryEntities` and deleted-candidate helper | 233, 271, 317, 437, 575, 673, 724, 759, 819, 849, 855 | re-throw, wrap, swallow |
| `src/services/entity_queries.ts` | `getEntityWithProvenance` | 1095, 1126, 1207 | re-throw, swallow |
| `src/services/field_provenance.ts` | `getFieldProvenance` | 85, 111, 203 | re-throw |
| `src/services/scoped_reads.ts` | owned storage path and entity lookups | 85, 104 | wrap with cause |
| `src/services/mcp_auth.ts` | scoped credential checks | 117, 176, 213 | re-throw |
| `src/services/mcp_oauth.ts` | `validateTokenAndGetConnectionId` | 2462 | re-throw |

MCP tools sharing these reads (a failed read must produce an MCP error carrying
`READ_UNAVAILABLE`, not an empty or not-found result):

| Shared read | MCP tools |
| --- | --- |
| Entity snapshot and provenance | `retrieve_entity_snapshot`, `retrieve_field_provenance` |
| Entity query and identifier lookup | `retrieve_entities`, `retrieve_entity_by_identifier`, `identify_entity_by_signals` |
| Observation list | `list_observations`, `retrieve_graph_neighborhood` |
| Relationship list and related entities | `list_relationships`, `get_relationship_snapshot`, `retrieve_related_entities`, `retrieve_graph_neighborhood` |
| Entity lookup for graph expansion | `retrieve_related_entities`, `retrieve_graph_neighborhood` |

REST bearer admission has no corresponding MCP tool call: it runs before tool
dispatch. The exact-identity mode of `retrieve_entities` retains its separate
`unproved` contract.

The identifier search wrap at line 380 loses the code when the error message is
unrelated to timeout wording. The fragment and relationship decoration
catches must check read-unavailable errors before using their fallback paths.
The exact-identity read is the deliberate exception: its contract is to answer
`unproved` (HTTP 200, no uniqueness proof) whenever the pinned read view is not
available, and `tests/security/exact_identity_transport.test.ts` pins that
behaviour while a read view is held. `unproved` is the restrictive answer, not
a false not-found, so it is left as on main. The relationship attribution helper must not turn a failed
read into an empty attribution map.

`getOwnedSource` is used by the MCP server, not a REST route. Its former direct
read-unavailable re-throw was outside this REST conversion inventory. The
storage-path and entity lookup wraps retain the original error as `cause`.
