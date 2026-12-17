---
title: Inspector — Observations and Sources
summary: View retained observations against an entity and inspect their available provenance.
category: development
subcategory: ui
order: 30
audience: developer
visibility: public
tags: [inspector, observations, sources]
---

# Inspector — Observations and Sources

The Observations and Sources screen (`/inspector/observations-and-sources`)
exposes the stored records underneath entity snapshots:

- **Observations** are facts about an entity. Normal writes and corrections do not edit stored content; lifecycle operations are listed in [observation row lifecycle](../../subsystems/observation_architecture.md#24-observation-row-lifecycle).
- **Sources** are the records that produced observations — emails, file
  imports, manual entries. Their stored content is not edited either; reinterpretation
  creates new observations against the same source.

This screen makes the relationship between the two explicit so operators can
see which stored observation set each current field on an entity.

## What you see

- **Observation log.** Filterable by entity, source, observed-at range. Each
  row shows the entity, field path, observed value, and source.
- **Source detail.** Per-source view including the raw payload (if surfaced
  by the source's parser), observations that remain stored, and provenance
  metadata (parser, config hash, timestamp).
- **Reinterpretation history.** When a single source has produced multiple
  observation generations, the screen surfaces the chain so you can see how
  interpretation evolved.

## Why this matters

Per `docs/foundation/observation_architecture.md` and
`docs/architecture/idempotence_pattern.md`, each current entity field names
the observation that set it; an observation may have no source. This screen is the
view a human uses to verify that the State Layer's truth claims are sound.

## Related

- `docs/subsystems/sources.md`
- `docs/subsystems/observation_architecture.md`
- `docs/architecture/idempotence_pattern.md`
- `docs/foundation/timeline_events.md`
