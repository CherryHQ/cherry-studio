---
description: Canonical ubiquitous-language glossary defining one meaning per core Cherry Studio domain term
---

# Domain Glossary

English | [中文](glossary.zh.md)

This glossary defines the canonical ubiquitous language across Cherry Studio's codebase, reference documentation, and Agent Notes. Each term has one meaning; when code or documentation prose contradicts a term here, fix the drift rather than coining a synonym.

For UI and documentation localization mappings (kept in sync with `scripts/i18n-glossary.json`), see [Documentation Terminology](./i18n/terminology.md). This glossary owns **domain semantics and boundaries**; `terminology.md` owns **cross-locale wording**.

## Chat & AI Agent Domain

| Term | Canonical definition | Owning reference |
| --- | --- | --- |
| `Assistant` | A user-configured chat persona combining system prompt, model defaults, and tool settings. Distinct from `Agent`. | [Chat Reference](./references/chat/README.md) |
| `Topic` | One conversation thread inside an `Assistant`, storing messages as a tree keyed by `topicId`. | [Chat Reference](./references/chat/README.md) |
| `Agent` | An autonomous coding agent with its own session, workspace, tools, and harness runtime. Distinct from `Assistant`. | [AI Reference](./references/ai/README.md) |
| `Agent Session / Product Thread` | Cherry Studio's user-facing agent conversation tree (`ProductSessionId`, `agent_session` / `agent_session_message`), owning immutable UI history, active branch, metadata, and workspace assignment independently of any underlying harness. | [Agent Session Architecture](./references/ai/agent-session-architecture.md) |
| `Harness Thread` | A concrete runtime execution thread (`HarnessContextId` / `NativeThreadId`, `agent_session_context`) owned by a registered driver (`pi-durable`, `claude-code`, or `local`), bound to a `Product Thread`. | [Agent Session Architecture](./references/ai/agent-session-architecture.md) |
| `Child Thread (Sub-Agent)` | A delegated sub-agent execution thread whose projection and lifecycle remain independent of its parent turn. | [AI Reference](./references/ai/README.md) |
| `Workspace` | A directory or worktree attached to an `Agent` where its file and command tools execute. | [AI Reference](./references/ai/README.md) |
| `Local Agent Runtime` | A locally spawned CLI agent process (`LocalRuntimeDriver`, supporting ACP, Codex, Cursor, or Local Claude Code) that may call remote models; strictly distinct from `Local Model Bundle`. | [Local Agent Runtime](./references/ai/local-agent-runtime.md) |
| `Tool Approval` | Main-authoritative permission gating (`ToolApprovalRegistry`) for native and MCP tool calls; renderers submit decisions over IPC and never mutate `approved`/`denied` tool parts directly. | [Tool Approval](./references/ai/tool-approval.md) |
| `Channel` | An external messaging platform integration (`ChannelManager` / `ChannelAdapter`) bridging external chats into Cherry Studio's AI pipeline. | [AI Reference](./references/ai/README.md) |

## Models, Providers & Streaming

| Term | Canonical definition | Owning reference |
| --- | --- | --- |
| `Provider` | A model vendor or relay configuration (`ProviderService`) owning credentials, host metadata, and endpoint configs. | [Provider & Model Reference](./references/provider-model/README.md) |
| `Model` | An addressable inference model belonging to a `Provider` (or installed as a `Local Model Bundle`), selected per assistant, agent, or request. | [Provider & Model Reference](./references/provider-model/README.md) |
| `Endpoint` | One wire-protocol endpoint configured on a `Provider` (`Provider.endpointConfigs[ep]`), carrying its own `Adapter Family`. | [AI Reference](./references/ai/README.md) |
| `Adapter Family` | Per-endpoint selector choosing which `@ai-sdk/*` dialect package handles requests (`adapterFamily`), never inferred from `apiHost` heuristics at request time. | [AI Reference](./references/ai/README.md) |
| `Stream (AiStreamManager)` | Main-owned active generation pipeline keyed by `topicId` with at most one active stream per topic, equal multi-window/SSE/channel subscribers, and main-owned terminal persistence. | [Stream Manager](./references/ai/stream-manager.md) |
| `Local Model Bundle` | A verified on-disk package of local inference weights (embedding, OCR, ASR, or LLM) and shared native runtime managed by `LocalModelService`; strictly distinct from `Local Agent Runtime`. | [Local Models](./references/ai/local-models.md) |
| `Context` | Structured message, tool, and attachment state supplied to an LLM (or a bounded `Context Pack` supplied to a Coding Agent before edits). | [AI Reference](./references/ai/README.md) |

## Gateway & Remote Access

| Term | Canonical definition | Owning reference |
| --- | --- | --- |
| `Unified Gateway` | Cherry Studio's local/LAN HTTP & in-process object translation server (`ApiGatewayService`) speaking OpenAI, Anthropic, Gemini, Cherry REST, and MCP protocols. | [Unified Gateway Reference](./references/api-gateway/README.md) |
| `Internal Gateway Listener` | An ephemeral loopback-only listener managed by `ApiGatewayService` for Cherry's own internal consumers (Claude Code, PDF translation), independent of the user's public gateway preference. | [Unified Gateway Reference](./references/api-gateway/README.md) |
| `Remote Access (Paired Device)` | A Noise-encrypted WebSocket client authorized with domain-scoped grants (`configuration`, `agent`), never usable as a fallback credential for ordinary `/v1` or `/v1beta` HTTP routes. | [Unified Gateway Reference](./references/api-gateway/README.md) |

## Memory, Knowledge & Extensions

| Term | Canonical definition | Owning reference |
| --- | --- | --- |
| `Knowledge Base` | A user-built document collection ingested, chunked, embedded, and queried via retrieval. | [Knowledge Reference](./references/knowledge/README.md) |
| `Agent File Memory` | File-backed agent memory (`SOUL.md` / `USER.md` / `FACT.md` / `JOURNAL.jsonl`), distinct from `Knowledge Base` and the `@cherry/memory` MCP server (v1 Global Memory was removed in v2). | [Memory Reference](./references/memory/README.md) |
| `MCP` | Model Context Protocol servers (built-in or external) exposing tools, resources, and prompts through `McpRuntimeService`. | [AI Reference](./references/ai/README.md) |
| `MCP Skill` | An on-demand remote skill package advertised over MCP (`io.modelcontextprotocol/skills`), verified per read without installing into local skill directories or granting extra execution policy. | [MCP Skills Client](./references/ai/mcp-skills-client.md) |
| `Plugin` | A built-in or installed host extension sharing host `peerDependencies` (`react`, `@cherrystudio/plugin-sdk`, `@cherrystudio/ui`) inside the application runtime; distinct from `Mini App`. | [Plugin Reference](./references/plugin/README.md) |
| `Mini App` | A static `.miniapp` zip package served from `cherry-miniapp://<appId>/` inside a sandboxed `<webview>` with opaque origin and manifest-gated `window.cherry` APIs; distinct from `Plugin`. | [Mini App Reference](./references/mini-app/README.md) |
| `Capability` | A declared and enforced feature boundary: either measured agent-runtime capabilities (`RuntimeCapabilities`) or a manifest-gated `window.cherry.*` permission granted to a `Mini App`. | [Mini App Reference](./references/mini-app/README.md) |

## Data & IPC Systems

| Term | Canonical definition | Owning reference |
| --- | --- | --- |
| `DataApi` | Main-owned REST-shaped IPC contract for SQLite-backed business data (`useQuery` / `useMutation` in renderer). | [Data Systems](./references/data/README.md) |
| `IpcApi` | Imperative command/event IPC layer (`src/main/ipc/`) for main-process actions that are not CRUD business records. | [IpcApi Reference](./references/ipc/README.md) |
| `Preference` | User-editable persistent setting defined via `scripts/data-classify` (`preferenceSchemas.ts`), distinct from disposable cache and pre-boot config. | [Data Systems](./references/data/README.md) |
| `Cache` | Disposable three-tier runtime/persisted cache (`CacheService`) for regenerable state that can be lost without user impact. | [Data Systems](./references/data/README.md) |
| `Shared Cache` | Main-authoritative ephemeral runtime state mirrored reactively to renderers (`CacheService.setShared` / `useSharedCacheValue`), never persisted as user preference. | [Data Systems](./references/data/README.md) |
| `BootConfig` | Synchronous file-based pre-lifecycle configuration (`boot-config.json`) read before `DbService` and `PreferenceService` initialize. | [Data Systems](./references/data/README.md) |
| `app_state` | Main-process SQLite table storing owner-private completion and reconciliation markers (migrations, seeding journals) so completed internal work does not repeat across restarts. | [Data Systems](./references/data/README.md) |

## Desktop Runtime & Infrastructure

| Term | Canonical definition | Owning reference |
| --- | --- | --- |
| `Lifecycle Service` | A main-process service registered in the IoC container (`@Injectable` + `application.get()`) because it owns long-lived resources or persistent side effects requiring phased `onInit`/`onStop`. | [Lifecycle Reference](./references/lifecycle/README.md) |
| `Direct-import Singleton` | A stateless or method-scoped main-process service exported directly (`export const x = new X()`) when it owns no long-lived resources or persistent side effects. | [Lifecycle Reference](./references/lifecycle/README.md) |
| `Utility Process` | An Electron child Node process managed by `UtilityProcessManager` for crash and native-library isolation (not a security sandbox; never runs untrusted code). | [Utility Process Reference](./references/utility-process/README.md) |
| `ProcessManager` | Business lifecycle service (`src/main/services/process/`) tracking app-owned external long-running child processes (`ChildProcessHandle`) for bounded shutdown; distinct from `Utility Process` and `BinaryManager`. | [Process Manager](./references/process-manager/README.md) |
| `BinaryManager` | Lifecycle service acquiring single-file third-party CLI executables through `mise` with snapshots and custom definitions; excludes model bundles and `LocalAgentInstallService`. | [BinaryManager Reference](./references/binary-manager/README.md) |
| `WindowManager` | Lifecycle service owning Electron `BrowserWindow` creation, pooling (`default` / `singleton` / `pooled`), bounds persistence, and layered `windowOptions`/`behavior`/`quirks` (exposes orthogonal primitives, not a shared `pin` concept). | [WindowManager Reference](./references/window-manager/README.md) |
| `Command` | A stable cross-surface application action (`CommandId`) registered in `COMMAND_DEFINITIONS` and dispatched across shortcuts, menus, and `CommandFocusScope` handlers. | [Command System](./references/command/README.md) |
| `Job & Scheduler` | Two-service background orchestration: `JobManager` owns DB-backed durable job execution and locks; `SchedulerService` owns cron, interval, and one-shot timing triggers. | [Job & Scheduler](./references/job-and-scheduler/README.md) |
| `Managed File (FileManager)` | Persistent app-managed file entry tracked with atomic writes, observation scopes, and cleanup policies, distinct from external user paths. | [File Reference](./references/file/README.md) |

## Documentation & Context Engineering

| Term | Canonical definition | Owning reference |
| --- | --- | --- |
| `Domain Invariant (INV-*)` | A globally unique contract declared in `docs/dev/references/<domain>/README.md`, verified for uniqueness and enforcing-path existence by `@cherrystudio/docs-content-mapper`. | [Documentation Index](./README.md) |
| `Quirk (@quirk)` | A structured ≤ 6-line source JSDoc block (`@quirk`, `@why`, `@revisit`) colocated with a single-point upstream/OS/SDK workaround and paired with a regression test. | [Documentation Index](./README.md) |
| `Agent Note` | A lifecycle-tracked engineering decision record (`proposed` / `implemented` / `rejected` / `archived`) under `.agents/notes/`; explains why decisions were made, while `docs/dev/references/` owns current shipped behavior. | [Agent Notes](../../.agents/notes/README.md) |
| `Context Pack` | A deterministic ≤ 1,500-token pre-edit summary emitted by `pnpm context`, aggregating owning domain invariants, tombstones, target and 1-hop `@quirk` blocks, glossary terms, and guideline pointers. | [Documentation Index](./README.md) |
