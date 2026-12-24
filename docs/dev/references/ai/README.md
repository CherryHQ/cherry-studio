---
description: Entry point mapping the AI pipeline docs, src/main/ai code layout, chat-turn flow, runtimes, and key invariants
sources:
  - src/main/ai
  - src/renderer/services/aiTransport
---

# AI Reference

This is the entry point for Cherry Studio's AI pipeline: main-process provider
calls, AI SDK chat execution, registered agent-session runtimes, and the
renderer-side transport that connects to them.

## Quick navigation

### Top-level architecture

| Document | What it covers |
|---|---|
| [Core Architecture](./core-architecture.md) | End-to-end call flow: `ai.stream.open` IpcApi route → context provider → AiStreamManager → runtime → broadcast / persist |
| [Stream Manager](./stream-manager.md) | Active-stream registry, listeners, reconnect, abort, queue/yield/continuation steering, persistence backends |
| [Agent Session Architecture](./agent-session-architecture.md) | Product vs. Harness Thread ownership, SQLite schema, boundary enforcement, transition policy, handoff, and scoped autoGC |
| [Agent Session Runtime](./agent-session-runtime.md) | Agent-session host/driver split, follow-up admission, resume persistence, and the registered Claude Code and Pi Durable drivers |
| [Agent Runtime Packages](./agent-runtime-packages.md) | Standalone `@cherrystudio/agent-runtime*` SDK contracts: unified `create`/`open`, measured `RuntimeCapabilities`, MCP resume policy, and harness adapters |
| [Local Agent Runtime](./local-agent-runtime.md) | Installed CLI discovery, ACP and native connections, model ownership, and compatibility |
| [Agent Session Fork](./agent-session-fork.md) | Native fork behavior, service ownership, opaque checkpoints, workspace handling, publication, and recovery |
| [Agent Lifecycle](./agent-lifecycle.md) | Archive, restore, purge, workspace changes, schedule recovery, ownership boundaries, and Agent-side backup quiescing |
| [Remote Agent API Design](./remote-agent-access.md) | Target network and package APIs: device-level authorization, complete incremental events, receipts, and weak-network recovery |
| [Remote Agent Sequences and Modules](./remote-agent-sequences.md) | Target module map, connection states, and thirteen normal/failure sequence diagrams |
| [Remote Protocol and Desktop Implementation Design](./remote-agent-implementation.md) | Proposed package/Desktop files, function contracts, atomic admission, recovery, and lifecycle ownership |
| [Remote Agent Testing Specification](./remote-agent-testing.md) | Local WebSocket client acceptance, scenario matrix, crash injection, weak-network measurements, and test rules |
| [Adding an Agent Runtime](./adding-a-runtime.md) | Operational checklist for a new runtime: capability descriptor, driver package, registration points, design rules |
| [Adapter Family](./adapter-family.md) | How `provider.endpointConfigs[ep].adapterFamily` picks the right `@ai-sdk/*` package per request |
| [Provider State Ownership](./provider-state-ownership.md) | Where provider facts, endpoint dialects, connection overrides, and per-request controls belong |

### Subsystems

| Document | What it covers |
|---|---|
| [Agent Loop](./agent-loop.md) | Main-process `Agent.stream()`: single-pass stream, hook composition, observer pattern, error/abort semantics |
| [MCP Skills Client](./mcp-skills-client.md) | Remote skill discovery, verified lazy reads, tool approval, and Claude Code/Pi Durable integration |
| [Agent Prompt Layers](./agent-prompt-layers.md) | Agent System Prompt, workspace `system.md`, `SOUL.md`, precedence, update boundary, and variable lifecycle |
| [Params Pipeline](./params-pipeline.md) | `buildAgentParams` + `RequestFeature` model: how capabilities, plugins, tools, and provider-specific quirks are composed |
| [Tool Registry](./tool-registry.md) | Built-in web/knowledge/file/image/MCP-resource tools, selected MCP tools, meta-tools, and deferred exposition |
| [Chat Attachments](./chat-attachments.md) | How attached files reach the model: native file parts when supported, capped extracted text otherwise, `read_file` for overflow paging |
| [Provider Resolution](./provider-resolution.md) | `Provider.endpointConfigs` schema, endpoint resolution chain, variant suffixes, custom provider extensions (aihubmix, newapi) |
| [Model Retry & Fallback](./model-retry.md) | `ai-retry` integration: same-model transient retry + user-configured fallback models, `wrapModel` hook, `chat.retry.*` preferences, embedding/rerank policies |
| [Observability (trace / telemetry)](./observability.md) | `AiSdkSpanAdapter`, root span propagation, OTel attribute shape, local span projection, sinks |
| [Privacy Redaction](./privacy-redaction.md) | Opt-in local pre-egress masking (L1 secret, L2 rule, L3 ONNX NER), streaming restoration, Option B encrypted audit storage, and Settings UI |
| [Local Models](./local-models.md) | The local embedding / OCR bundle catalog, on-disk registry, and verified acquisition of models and shared native runtimes |
| [AI Usage Records](./ai-usage-records.md) | Best-effort per-provider-invocation usage/cost analytics: capture ownership, immutable attribution snapshots, message projection, bounded query API, migration, freshness |
| [Browser Use Design](./browser-use-design.md) | Browser automation ownership, capability gaps, and delivery roadmap |
| [Browser Use Implementation](./browser-use-implementation.md) | Session engine, MCP contracts, and implementation plan |

### Renderer-side glue

| Document | What it covers |
|---|---|
| [IPC Transport](./ipc-transport.md) | Commands, dispatch results, root/child projection subscriptions and topic-status mirror |
| [Execution Overlay](./execution-overlay.md) | Shared message snapshots/patches, bounded reconnect recovery, independent child views and root DB handoff |
| [Text Translation](./translation.md) | `translate.open` prompt streams, renderer-owned result handling, and Home `data-translation` persistence |
| [Tool Approval](./tool-approval.md) | Approval registry, Main-as-writer model, MCP auto-approve decisions |

## Where the code lives

> **Scope of the focused docs.** The reference documents in this folder map
> the **chat / stream pipeline** (dispatch → stream manager → runtime →
> tools → persistence → renderer transport). Channel designs cover the WeCom
> integration and the proposed DingTalk integration with their acceptance checks;
> the `channels/`, `skills/`, and `mcp/` subsystems are
> mapped in the tree below but do not yet have complete subsystem references.

```
src/main/ai/
├── AiService.ts                  ← provider operations, built-in tool init, approval decisions
├── runtime/                      ← AI execution backends + agent-session runtime registry
│   ├── aiSdk/                    ← Agent class, loop, observers, params/features
│   ├── claudeCode/               ← Claude Code driver, warm query, SDK adapter
│   ├── piDurable/                ← Durable native storage, execution and child projection wiring
│   ├── registerDrivers.ts        ← driver registration and lazy Claude Code wrapper + scoped GC
│   └── verifiedStorageUnlink.ts  ← capability-gated native storage unlinking
├── agentSession/                 ← agent-session topic host and thread-ownership model
│   ├── AgentSessionRuntimeService.ts
│   ├── threadOwnership.ts        ← branded IDs, narrowed HarnessContext state, pure transition policy
│   ├── sessionHistory.ts         ← clamped pre-admission reference-history handoff reader
│   ├── nativeSubmission.ts       ← input-to-context admission and outcome state transitions
│   ├── fork/                     ← independent fork publication & edit/fork action resolution
│   └── persistence/              ← AgentSessionMessageBackend (reply + checkpoint writes)
├── agents/                       ← AgentLifecycleService, AgentJobsService, runAgentTask, prompt, builtin/
├── channels/                     ← ChannelManager + IM adapters (discord/feishu/qq/slack/telegram/wechat/wecom) + security/
├── streamManager/                ← AiStreamManager + listeners + persistence backends
│   ├── AiStreamManager.ts        ← active-stream registry and dispatch owner
│   ├── context/                  ← ChatContextProvider implementations + dispatch
│   ├── lifecycle/                ← chat / prompt-only stream lifecycles
│   ├── listeners/                ← WebContents / Persistence / SSE / channel-adapter
│   ├── persistence/              ← MessageService / TemporaryChat backends
│   └── pipeStreamLoop.ts         ← shared chunk-pipe primitive
├── provider/                     ← provider config, endpoint resolution, custom providers
│   ├── custom/                   ← provider-specific adapters, transports, and wire profiles
│   ├── config.ts                 ← providerToAiSdkConfig (builder table)
│   ├── endpoint.ts               ← resolveEffectiveEndpoint + adapterFamily routing
│   ├── extensions.ts             ← ProviderExtension registrations
│   └── listModels.ts             ← per-provider model listing
├── mcp/                          ← McpRuntimeService / McpCatalogService, oauth/, built-in servers
│   └── servers/                  ← in-memory MCP server implementations (browser, filesystem)
├── skills/                       ← SkillService, SkillInstaller
├── contextBuild/                 ← context-window policy, compression, persisted tool output
├── localModel/                   ← local model catalog, acquisition, installation, utility-process inference
├── tokens/                       ← token estimation and modality profiles
├── tools/                        ← unified tool registry
│   └── adapters/
│       ├── aiSdk/                ← registry.ts, repair.ts; builtin/ (web_search/web_fetch/kb_*),
│       │                            mcp/ (server → ToolEntry sync), meta/ (tool_search/inspect/invoke;
│       │                            tool_exec defined but not injected), exposition/ (shouldDefer + applyDefer)
│       └── claudeCode/           ← agentTools.ts (registry → Claude Code runtime)
├── observability/                ← AI trace adapters (aiSdk / claudeCode), local projection, sinks
├── messages/                     ← UI part → AI SDK part conversion
├── types/                        ← AppProviderId, merged extension types, request types
└── utils/                        ← reasoning / model parameters / options / websearch helpers
```

## How a chat turn flows

1. Renderer command hook or conversation controller sends input →
   IpcApi `ai.stream.open` (`{ topicId, trigger, userMessageParts,
   parentAnchorId?, mentionedModelIds? }`).
2. The thin handler in `src/main/ipc/handlers/ai.ts` resolves the caller's
   managed window and delegates to `AiStreamManager.dispatchCommand`. Stream state stays in the manager; transport
   registration stays in IpcApi.
3. `dispatchStreamRequest` picks the first `ChatContextProvider` whose
   `canHandle(topicId)` matches (persistent chat / temporary / agent
   session) and calls `prepareDispatch` — that resolves models, persists
   the user message, builds listeners, and returns a `PreparedDispatch`.
4. `AiStreamManager.send(input)` **starts** a turn (no active stream): creates
   an `ActiveStream`, launches one `StreamExecution` per model. (A chat
   resubmit on a live topic is persisted + queued as a steer and takes the
   **inject** path — the running turn yields and `onExecutionDone` chains a
   continuation; an agent-session follow-up also injects, upserting listeners.)
5. Each execution's `runExecutionLoop` calls `AiService.streamText(request,
   signal)`, which builds params (`buildAgentParams`) and constructs an `Agent`
   composing hooks from `RequestFeature[]` (anthropic cache, gateway usage
   normalisation, reasoning extraction, …), then calls `agent.stream(messages,
   signal)` to open the AI SDK stream and yield `UIMessageChunk`s.
   Agent-session runtime requests are the exception: `AiService.streamText`
   routes them to `AgentSessionRuntimeService.openTurnStream()` so the
   registered driver can own the concrete agent runtime.
6. Each execution selects one content source. `chunks` uses `pipeStreamLoop` and
   `readUIMessageStream`; Pi, Pi Durable, and Claude use `messages` and `pipeMessageStream` over native
   projection views. Both publish the same `CherryUIMessage` model through the
   root projection and `onMessage` listeners. See [Stream Manager](./stream-manager.md).
7. On terminal (done / error / aborted / paused-for-approval), listeners get
   a typed terminal callback. `PersistenceListener` writes the final
   message via the appropriate `PersistenceBackend`.
8. Renderer reads the persisted row through `useQuery('/topics/:topicId/messages')`
   and disposes its overlay.

## Key invariants

- **Topic-level addressing.** Root chat streams are keyed by `topicId`.
  A topic has at most one active stream; subscribers are equal — there's no
  "owner" window. Child projections share the same delivery protocol while using their own owner-scoped subscription
  and remain independent of the parent's active turn.
- **Main owns persistence.** Renderer closing or crashing does not abort the
  stream and does not lose data — `PersistenceListener` writes on terminal
  regardless of who is listening.
- **Tool approval is Main-authoritative.** The renderer never writes
  `approved`/`denied` parts. It posts the decision over IPC and re-reads the
  authoritative row. See [Tool Approval](./tool-approval.md).
- **Adapter family per endpoint, not per provider.** Multi-endpoint relays
  (MiniMax, Silicon, AiHubMix, …) carry one `adapterFamily` per endpoint.
  Picking the SDK package never reads `apiHost` or provider id heuristics
  at request time. See [Adapter Family](./adapter-family.md).
- **One provider fact, one owner.** Host facts live on registry providers,
  protocol deviations on endpoint configs, user connection deltas on provider
  rows, and per-request choices on assistants. See
  [Provider State Ownership](./provider-state-ownership.md).

## MCP runtime compatibility

The MCP runtime uses SDK v2 and keeps the upstream schemas in its catalog.
Input validation honors an explicit `$schema` dialect and otherwise uses JSON
Schema 2020-12. Model adapters include any JSON `structuredContent` in text
without duplicating an equivalent server-provided JSON block; the stored result
retains its original content and media. The v1 bridges used by existing Agent
SDKs omit output schemas and expose non-object structured results through JSON
text. Main validates the original upstream output schemas.

Tools, prompts and resources share request-scoped interaction hosts and
cancellation. Modern stdio responses restore their caller's context by JSON-RPC
ID before the SDK continues an MRTR exchange. Interactive Agent sessions resolve
a live desktop window at request time; headless turns have no consent host.
Main validates form responses and closes pending dialogs on cancellation,
timeout or window closure. URL elicitation requires separate open and confirm
actions. OAuth can resume a request rejected by an authentication challenge;
unknown network outcomes are not replayed. Catalog/background reads cannot
start browser authorization.

The built-in sequential-thinking tool creates a `chainId` for thought 1.
Subsequent thoughts must provide that ID; completed chains and closed server
instances release their histories. History and branches are isolated per chain.

## Related references

- [Service Lifecycle](../lifecycle/README.md) — `AiService` extends `BaseService`
- [Data Layer](../data/README.md) — `MessageService`, `ModelService`,
  `ProviderService` (called from main-side AI code)
- [Window Manager](../window-manager/README.md) — projection subscriptions are scoped to managed windows
