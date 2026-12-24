---
description: Canonical ubiquitous-language glossary defining one meaning per core Cherry Studio domain term
---

# Domain Glossary

English | [中文](glossary.zh.md)

This glossary defines the canonical ubiquitous language across Cherry Studio's codebase, reference docs, and Agent Notes. Each term has one meaning; when code or prose contradicts a term here, fix the drift rather than coining a synonym.

## Core domain terms

| Term | Canonical definition | Owning reference |
| --- | --- | --- |
| `Assistant` | A user-configured chat persona combining system prompt, model defaults, and tool settings. Distinct from `Agent`. | [Chat Reference](./references/chat/README.md) |
| `Topic` | One conversation thread inside an `Assistant`, storing messages as a tree keyed by `topicId`. | [Chat Reference](./references/chat/README.md) |
| `Agent` | An autonomous coding agent with its own session, workspace, tools, and harness runtime. Distinct from `Assistant`. | [AI Reference](./references/ai/README.md) |
| `Product Session` | Cherry Studio's user-facing agent session record (`ProductSessionId`), owning UI history, metadata, and workspace assignment independently of any underlying CLI/SDK harness. | [AI Reference](./references/ai/README.md) |
| `Harness Thread` | A concrete runtime execution thread (`HarnessContextId` / `NativeThreadId`) owned by a registered driver (`pi-durable`, `claude-code`, or `local`), bound to a `Product Session`. | [AI Reference](./references/ai/README.md) |
| `Workspace` | A directory or worktree attached to an `Agent` where its file and command tools execute. | [AI Reference](./references/ai/README.md) |
| `Provider` | A model vendor or relay configuration (`ProviderService`) owning credentials, host metadata, and endpoint configs. | [Provider & Model Reference](./references/provider-model/README.md) |
| `Endpoint` | One wire-protocol endpoint configured on a `Provider` (`Provider.endpointConfigs[ep]`), carrying its own `Adapter Family`. | [AI Reference](./references/ai/README.md) |
| `Adapter Family` | Per-endpoint selector choosing which `@ai-sdk/*` dialect package handles requests (`adapterFamily`), never inferred from `apiHost` heuristics at request time. | [AI Reference](./references/ai/README.md) |
| `Local Model Bundle` | A verified on-disk package of local inference weights (embedding, OCR, ASR, or LLM) and shared native runtime managed by `LocalModelService`. | [AI Reference](./references/ai/README.md) |
| `Unified Gateway` | Cherry Studio's local/LAN HTTP & in-process object translation server (`ApiGatewayService`) speaking OpenAI, Anthropic, Gemini, Cherry REST, and MCP protocols. | [Unified Gateway Reference](./references/api-gateway/README.md) |
| `Internal Gateway Listener` | An ephemeral loopback-only listener managed by `ApiGatewayService` for Cherry's own internal consumers (Claude Code, PDF translation), independent of the user's public gateway preference. | [Unified Gateway Reference](./references/api-gateway/README.md) |
| `Context` | Structured message, tool, and attachment state supplied to an LLM (or a bounded `pnpm context` pack supplied to a Coding Agent before edits). | [AI Reference](./references/ai/README.md) |
| `Knowledge Base` | A user-built document collection ingested, chunked, embedded, and queried via retrieval. | [Knowledge Reference](./references/knowledge/README.md) |
| `DataApi` | Main-owned REST-shaped IPC contract for SQLite-backed business data (`useQuery` / `useMutation` in renderer). | [Data Systems](./references/data/README.md) |
| `IpcApi` | Imperative command/event IPC layer (`src/main/ipc/`) for main-process actions that are not CRUD business records. | [IpcApi Reference](./references/ipc/README.md) |
| `Preference` | User-editable persistent setting defined via `scripts/data-classify` (`preferenceSchemas.ts`), distinct from disposable cache and pre-boot config. | [Data Systems](./references/data/README.md) |
| `Shared Cache` | Main-authoritative ephemeral runtime state mirrored reactively to renderers (`CacheService.setShared` / `useSharedCacheValue`), never persisted as user preference. | [Data Systems](./references/data/README.md) |
| `BootConfig` | Pre-lifecycle configuration read before `DbService` and `PreferenceService` initialize. | [Data Systems](./references/data/README.md) |
| `Domain Invariant (INV-*)` | A globally unique contract declared in `docs/dev/references/<domain>/README.md`, verified for uniqueness and enforcing-path existence by `@cherrystudio/docs-content-mapper`. | [Documentation Index](./README.md) |
| `Quirk (@quirk)` | A structured ≤ 6-line source JSDoc block (`@quirk`, `@why`, `@revisit`) colocated with a single-point upstream/OS/SDK workaround and paired with a regression test. | [Documentation Index](./README.md) |
