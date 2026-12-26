---
description: Entry point for the memory mechanisms — Agent File Memory, Knowledge Base, and MCP Memory — plus the status of the v1 Global Memory feature
sources:
  - src/main/ai/agents/prompt/promptContext.ts
  - src/main/ai/mcp/servers/agentMemory.ts
  - src/main/ai/mcp/servers/memory.ts
  - src/main/features/knowledge
---

# Memory Reference

English | [中文](README.zh.md)

Cherry Studio provides three memory mechanisms that differ in who they serve,
how they persist, and where they are stored: file-based memory for Agents
(`SOUL.md` / `USER.md` / `FACT.md` / `JOURNAL.jsonl`), the Knowledge Base, and
the built-in `@cherry/memory` MCP server. The v1 "Global Memory" toggle was
removed in v2 ([#14250](https://github.com/CherryHQ/cherry-studio/issues/14250));
see the overview for what to use instead.

## Ownership & ACL

- **Agent File Memory (`src/main/ai/mcp/servers/agentMemory.ts`)**: Owns per-agent durable files (`SOUL.md`, `USER.md`, `memory/FACT.md`, `memory/JOURNAL.jsonl`) under each agent's validated data directory (`assertAgentDataDirectory`), serializing writes via `withAgentMemoryFileLock`, atomic temp-file rename for `FACT.md`, and append-only JSONL writes for `JOURNAL.jsonl`.
- **Session prompt context (`src/main/ai/agents/prompt/promptContext.ts`)**: Loads Cherry-owned bootstrap guidance and agent identity/memory files (`SOUL.md`, `USER.md`) into session prompts, keeping explicit `system.md` overrides distinct from Cherry context and ignoring symlinked files or directories.
- **Knowledge Base (`src/main/features/knowledge`)**: Owns user-curated document collections and retrieval indexes shared across Assistants and Agents through explicit lookup tools rather than automatic prompt injection.
- **Built-in MCP Memory (`src/main/ai/mcp/servers/memory.ts`)**: Exposes the `@cherry/memory` knowledge-graph server (`createMemoryEndpoint`) over `memory.json` with schema-validated entity, relation, and observation operations.

## Invariants

- `INV-MEMORY-01` — Agent File Memory is scoped strictly per agent under its validated data directory (`SOUL.md`, `USER.md`, `memory/FACT.md`, `memory/JOURNAL.jsonl`); `FACT.md` writes are atomic with no leftover temp files, and disabled workspace plugins block stale memory writes without corrupting `JOURNAL.jsonl`. (Enforced by: `src/main/ai/mcp/servers/__tests__/agentMemory.test.ts`, `src/main/ipc/handlers/__tests__/agent.test.ts`)
- `INV-MEMORY-02` — Session prompt construction loads agent memory files (`SOUL.md`, `USER.md`) into the prompt context without silently swallowing unreadable explicit `system.md` overrides. (Enforced by: `src/main/ai/agents/prompt/promptContext.test.ts`)
- `INV-MEMORY-03` — The built-in `@cherry/memory` MCP server validates tool inputs against its advertised schema and leaves the knowledge graph unchanged when an operation references an unknown entity or fails mid-batch. (Enforced by: `src/main/ai/mcp/servers/__tests__/memory.test.ts`)

## Deprecated & Anti-patterns

- **v1 Global Memory (`feature.memory.enabled`)**: Removed in v2 ([#14250](https://github.com/CherryHQ/cherry-studio/issues/14250)); do not reintroduce an app-wide auto-extraction settings toggle. Use Agent File Memory (`USER.md`) for Agents and assistant prompts or Knowledge Bases for Assistants.
- **Unvalidated or non-atomic writes to agent memory**: Never write `FACT.md` without `assertAgentDataDirectory`, `withAgentMemoryFileLock`, symlink checks, and atomic temp-file rename, and never rewrite `JOURNAL.jsonl` in place (it is append-only and read-only in the UI).
- **Swallowing unreadable `system.md` overrides**: Prompt construction must fail explicitly when an explicit `system.md` file is unreadable or not a regular file rather than silently falling back.
- **Conflating memory mechanisms**: Enabling or updating one mechanism (Agent File Memory, Knowledge Base, or `@cherry/memory`) does not sync with or replace the others.

## Documents

| Document | What it covers |
|---|---|
| [Memory Feature Overview](./overview.md) | Comparison of the mechanisms: scope, persistence, storage, and when to use each; plus the v1 Global Memory removal note |
