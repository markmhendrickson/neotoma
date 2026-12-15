---
path: /versioned-history
locale: en
page_title: Corrections and current state
shell: detail
translation_status: canonical
nav_group: guides
nav_order: 51
---

A correction is added as a new observation; it doesn't overwrite the earlier one. Entity state is computed from observations, and current values expose field provenance.

```bash
# Current snapshot
neotoma entities search --query "Ana Rivera" --entity-type contact

# Observations currently associated with the entity
neotoma observations list --entity-id <entity_id>
```
