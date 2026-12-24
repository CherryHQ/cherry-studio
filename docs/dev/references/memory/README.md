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

## Invariants

- `INV-MEMORY-01` — Agent File Memory is scoped strictly per agent under its validated data directory (`SOUL.md`, `USER.md`, `memory/FACT.md`, `memory/JOURNAL.jsonl`); `FACT.md` writes are atomic with no leftover temp files, and disabled workspace plugins block stale memory writes without corrupting `JOURNAL.jsonl`. (Enforced by: `src/main/ai/mcp/servers/__tests__/agentMemory.test.ts`, `src/main/ipc/handlers/__tests__/agent.test.ts`)
- `INV-MEMORY-02` — Session prompt construction loads agent memory files (`SOUL.md`, `USER.md`) into the prompt context without silently swallowing unreadable explicit `system.md` overrides. (Enforced by: `src/main/ai/agents/prompt/promptContext.test.ts`)
- `INV-MEMORY-03` — The built-in `@cherry/memory` MCP server validates tool inputs against its advertised schema and leaves the knowledge graph unchanged when an operation references an unknown entity or fails mid-batch. (Enforced by: `src/main/ai/mcp/servers/__tests__/memory.test.ts`)

| Document | What it covers |
|---|---|
| [Memory Feature Overview](./overview.md) | Comparison of the mechanisms: scope, persistence, storage, and when to use each; plus the v1 Global Memory removal note |
