---
path: /auditable-change-log
locale: en
page_title: Field provenance
shell: detail
translation_status: canonical
nav_group: guides
nav_order: 53
---

Current entity values carry provenance that identifies the observations used to compute them. Inspect that provenance when checking a value's source.

```bash
neotoma observations list --entity-id <entity_id>
neotoma relationships list --entity-id <entity_id>
```
