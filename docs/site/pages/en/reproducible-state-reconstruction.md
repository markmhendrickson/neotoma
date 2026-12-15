---
path: /reproducible-state-reconstruction
locale: en
page_title: Current entity state
shell: detail
translation_status: canonical
nav_group: guides
nav_order: 58
---

Entity state is computed from the observations currently stored for an entity. The same observations and reducer configuration produce the same current snapshot. Back up the database and source files to preserve stored data.

```bash
neotoma timeline list
neotoma entities list --type task --limit 20
```
