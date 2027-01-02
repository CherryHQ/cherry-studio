---
description: AI domain contract — ownership, agent-runtime & local-model boundaries, compiled invariants, anti-patterns, and navigation
sources:
  - src/main/ai
  - src/renderer/services/aiTransport
---

# AI Reference

English | [中文](README.zh.md)

This is the domain contract for Cherry Studio's AI pipeline: main-process provider calls, AI SDK chat execution, registered agent-session runtimes, local model bundles, and renderer transport.

## Ownership & ACL

- **Stream execution & persistence (`@ref src/main/ai/streamManager/AiStreamManager.ts#AiStreamManager`)**: Owns active streams keyed by `topicId`, equal multi-window/SSE/channel subscribers, and terminal persistence via `PersistenceListener` so renderer disconnects never lose replies.
- **Agent session vs. harness ownership (`@ref src/main/ai/agentSession/threadOwnership.ts#ProductSessionId`, `@ref src/main/ai/agentSession/threadOwnership.ts#HarnessContextId`)**: Product sessions own UI history, metadata, and workspace bindings; registered runtime drivers own concrete execution threads (`pi-durable`, `claude-code`, `local`).
- **Tool approval (`src/main/ai/toolApproval/`)**: Main is the sole authority for approval decisions; renderers post decisions over IPC and re-read authoritative state.
- **Provider & endpoint resolution (`src/main/ai/provider/`)**: Registry providers own host facts; `Provider.endpointConfigs[ep].adapterFamily` owns SDK dialect selection; provider rows own user connection deltas; assistants own per-request model choices.
- **Local models (`@ref src/main/ai/localModel/LocalModelService.ts#LocalModelService`)**: Owns local embedding, OCR, redaction, ASR, TTS, and LLM bundle catalogs, verified acquisition/installation, and utility-process inference lifecycles.
- **Live interpretation ([`src/main/ai/interpretation/`](../../../../src/main/ai/interpretation/README.md))**: `InterpretationSessionService` owns the single interpretation session, its captions, and the engine boundary; `VoiceSessionService` owns the audio reservation that keeps it apart from dictation and read-aloud.

## Domain model

Shipped desktop agent-session runtimes are closed to three registered driver kinds (`@ref src/main/ai/agentSession/threadOwnership.ts#LiveRuntimeKind`):

```ts type-equiv from="src/main/ai/agentSession/threadOwnership.ts#LiveRuntimeKind"
type ShippedRuntimeKind = 'pi-durable' | 'claude-code' | 'local'
```

- **Thread identities**: Branded `ProductSessionId`, `ProductMessageId`, `HarnessContextId`, `DurableStoreId`, and `NativeThreadId` isolate product records from native driver threads across handoffs and forks.
- **Unified projection**: Both AI SDK `chunks` (`pipeStreamLoop`) and native driver `messages` (`pipeMessageStream`) emit the same `CherryUIMessage` model to root and independent child projections.
- **Local model bundles**: Versioned weights plus shared native runtimes (llama.cpp / ONNX / sherpa-onnx / MLX) verified by digest before registration.

## Invariants

- `INV-AI-01` — Root chat streams are addressed by `topicId` with at most one active stream per topic; all subscribers are equal with no owner window, and child projections stay independent of the parent turn. (Enforced by: `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`, `src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts`)
- `INV-AI-02` — Main owns stream persistence; closing or crashing a renderer window does not abort an active stream or drop terminal message persistence. (Enforced by: `src/main/ai/streamManager/__tests__/AiStreamManager.dispatch.test.ts`)
- `INV-AI-03` — Tool approval is Main-authoritative; the renderer never mutates `approved`/`denied` tool parts directly and every MCP/native gate obeys the formal approval model. (Enforced by: `src/main/ai/toolApproval/__tests__/ToolApprovalRegistry.test.ts`, `src/main/ai/toolApproval/__tests__/nativeDecision.test.ts`)
- `INV-AI-04` — SDK dialect selection reads `provider.endpointConfigs[ep].adapterFamily` per endpoint and never infers dialects from `apiHost` or provider-ID heuristics at request time. (Enforced by: `src/main/ai/provider/__tests__/endpoint.test.ts`)
- `INV-AI-05` — Product session IDs and Harness thread IDs remain strictly branded and separated across submission, handoff, and fork boundaries. (Enforced by: `src/main/ai/agentSession/__tests__/threadOwnership.test.ts`)
- `INV-AI-06` — Claude Code environment construction on Linux fails fast with actionable guidance when `DBUS_SESSION_BUS_ADDRESS` is blank rather than spawning a doomed `zypak` child. (Enforced by: `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`)
- `INV-AI-07` — Local model installation and catalog upgrades verify exact bundle/decoder paths and digests before marking a model ready, preventing incompatible weights from passing size-only checks. (Enforced by: `src/main/ai/localModel/installation/__tests__/funasrUpgrade.test.ts`, `src/main/ai/localModel/installation/__tests__/BundleInstaller.test.ts`)

## Deprecated & Anti-patterns

- **Retired legacy built-in `'pi'` runtime**: Removed from production and `LiveRuntimeKind`; use `'pi-durable'`, `'claude-code'`, or `'local'`.
- **No unbranded session/thread IDs**: Never pass raw strings or swap `ProductSessionId` and `HarnessContextId`; see [Agent Thread Guidelines](../../guidelines/agent-thread-boundaries.md).
- **No `apiHost` adapter heuristics**: Always declare `adapterFamily` per endpoint in `endpointConfigs`.
- **No raw agent-session message writes**: Write through `AgentSessionMessageWriter` (enforced by `tool-media/*` Oxlint rules).

## Documentation map

### Core architecture & runtimes

| Document | Covers |
| --- | --- |
| [Code Layout, Turn Flow, and MCP Compatibility](./code-layout-and-mcp.md) | Full `src/main/ai/` directory tree, 8-step chat-turn flow, and MCP SDK v2 compatibility |
| [Core Architecture](./core-architecture.md) | `ai.stream.open` → context provider → `AiStreamManager` → runtime → broadcast / persist |
| [Stream Manager](./stream-manager.md) | Active-stream registry, listeners, reconnect, abort, steering, and persistence backends |
| [Agent Session Architecture](./agent-session-architecture.md) | Product vs. Harness Thread ownership, SQLite schema, transitions, handoff, and autoGC |
| [Agent Session Runtime](./agent-session-runtime.md) | Host/driver split, follow-up admission, resume persistence, Claude Code & Pi Durable drivers |
| [Agent Runtime Packages](./agent-runtime-packages.md) | Standalone `@cherrystudio/agent-runtime*` SDK contracts and capabilities |
| [Local Agent Runtime](./local-agent-runtime.md) | Installed CLI discovery, ACP/native connections, and model ownership |
| [Agent Session Fork](./agent-session-fork.md) | Native fork behavior, checkpoints, workspace handling, and recovery |
| [Agent Lifecycle](./agent-lifecycle.md) | Archive, restore, purge, workspace changes, schedules, and backup quiescing |
| [Adding an Agent Runtime](./adding-a-runtime.md) | Checklist for adding a new capability descriptor and driver package |
| [Local Models](./local-models.md) | Local chat, embedding, OCR, redaction, ASR, and TTS catalog, on-disk registry, and verified acquisition |
| [Agent Thread Guidelines](../../guidelines/agent-thread-boundaries.md) | Compile-time `ts bad` anti-patterns for branded IDs, `HandoffState`, and `LiveRuntimeKind` |

### Subsystems, remote access & renderer transport

| Document | Covers |
| --- | --- |
| [Agent Loop](./agent-loop.md) | `Agent.stream()` single-pass loop, hook composition, and abort semantics |
| [Params Pipeline](./params-pipeline.md) | `buildAgentParams` + `RequestFeature[]` composition |
| [Privacy Redaction](./privacy-redaction.md) | Local detection before dispatch, streaming restoration, encrypted audits, and settings |
| [Adapter Family](./adapter-family.md) / [Provider Resolution](./provider-resolution.md) / [Provider State Ownership](./provider-state-ownership.md) | Endpoint dialects, variant suffixes, custom extensions, and provider fact ownership |
| [Tool Registry](./tool-registry.md) / [Tool Approval](./tool-approval.md) / [MCP Skills Client](./mcp-skills-client.md) | Unified tools, Main-authoritative approvals, and remote skill discovery |
| [Agent Prompt Layers](./agent-prompt-layers.md) / [Chat Attachments](./chat-attachments.md) / [Text Translation](./translation.md) | Prompt precedence, native/extracted attachments, and `translate.open` streams |
| [Model Retry & Fallback](./model-retry.md) / [Observability](./observability.md) / [AI Usage Records](./ai-usage-records.md) / [Image Generation Parameters](./image-generation-parameters.md) | Retry policies, OTel tracing, usage attribution, and image params |
| [Remote Agent API](./remote-agent-access.md) / [Sequences](./remote-agent-sequences.md) / [Implementation](./remote-agent-implementation.md) / [Testing](./remote-agent-testing.md) | Remote WebSocket agent contracts, sequences, and weak-network testing |
| [Browser Use Design](./browser-use-design.md) / [Implementation](./browser-use-implementation.md) | Browser automation ownership and MCP session engine |
| [IPC Transport](./ipc-transport.md) / [Execution Overlay](./execution-overlay.md) | Renderer stream transport, overlays, and root DB handoff |
| [Service Lifecycle](../lifecycle/README.md) / [Data Layer](../data/README.md) / [Window Manager](../window-manager/README.md) | Cross-domain lifecycle, storage, and managed-window contracts |
