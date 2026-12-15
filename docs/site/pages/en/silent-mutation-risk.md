---
path: /silent-mutation-risk
locale: en
page_title: Inspecting state changes
shell: detail
translation_status: canonical
nav_group: guides
nav_order: 55
---

Inspect the current entity snapshot and field provenance when a value is unexpected. Corrections add new observations without overwriting earlier ones.

```bash
neotoma observations list --entity-id <entity_id>
neotoma relationships list --entity-id <entity_id>
```
