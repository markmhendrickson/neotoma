---
title: What Neotoma Is
summary: A plain-language orientation to Neotoma, the deterministic memory layer your AI agents share.
category: getting_started
audience: user
visibility: public
order: 10
featured: true
tags: [overview, orientation, getting-started]
---

# What Neotoma Is

Neotoma is a memory layer for your AI agents. You run it on your own machine. Your agents store facts and read the current state across connected tools and sessions. You own the local data and can inspect observations that remain stored.

## The problem it solves

You use more than one AI agent: maybe Claude Code, Cursor, ChatGPT, and Codex. Each one starts every session knowing nothing. You re-explain the same context. Two agents store two versions of the same person. You correct a fact in one tool and it is wrong again in the next. Neotoma gives those agents one shared, consistent memory so the context carries over and projected corrections hold while their observations remain stored with the entity.

## How it is different from chat memory and RAG

Most "AI memory" stores text and finds it again by similarity. That is useful for recall, but it does not give you a reliable, current version of a fact, and it cannot show you why a value is what it is.

Neotoma is a state layer. It records facts as observations, resolves them into entities (a person, a task, a transaction), and computes a current snapshot for each entity. Normal writes and corrections do not edit stored content; [lifecycle operations](../subsystems/observation_architecture.md#24-observation-row-lifecycle) can change retained rows. Three things follow:

- **Deterministic.** The same observations always produce the same snapshot. IDs are derived by hashing the inputs, so results are reproducible.
- **Corrected by addition, and traceable.** Corrections add observations without editing stored content. [Lifecycle operations](../subsystems/observation_architecture.md#24-observation-row-lifecycle) can reassign, remove, or rewrite stored observations. Each current field in a snapshot names the observation that set it, and that observation names its source when it has one.
- **Yours.** In single-user mode, data lives in local SQLite and file storage under a directory you control. Nothing is used for training. Snapshot export carries current entity state and provenance references, not observation history.

## What it stores

Any typed record: contacts, tasks, transactions, contracts, decisions, events, and types you invent. The schema is flexible; Neotoma infers fields from your data and evolves the schema over time. You can ingest files too (PDF, CSV, Parquet, JSON, text), and agents extract structured records from them.

## How you use it

You reach the same memory four ways, all backed by one contract:

- **Your AI agents** call it through the MCP protocol (the main path).
- **The Inspector** is a bundled web app for browsing current records and retained observations. See [Using the Inspector](using_the_inspector.md).
- **The CLI** (`neotoma`) is for setup, scripting, and direct access.
- **The REST API** is for building your own applications on top.

## Next steps

- [Getting Started](getting_started.md): install, connect a tool, run your first ingestion.
- [Working with your memory](working_with_your_memory.md): what gets stored, correcting, merging, searching, exporting.
- For the deeper model, see [Architecture](../architecture/architecture.md) and [Determinism](../architecture/determinism.md).

## What it is not

Neotoma is not a note-taking app or a personal wiki. It is not a hosted product — it runs on your own machine and your data stays there. Installing it takes npm and the command line today; a guided installation is intended but not yet available. It is not a retrieval cache; similarity search is an optional secondary feature, not the point. For who it suits best, see the [ICP](../icp/icp_from_functionality.md).
