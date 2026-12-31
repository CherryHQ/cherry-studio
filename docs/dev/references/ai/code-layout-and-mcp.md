---
description: Complete src/main/ai directory layout, chat-turn execution sequence, plugin market catalog, and MCP runtime compatibility notes
sources:
  - src/main/ai
  - src/main/features/plugins/marketplace
  - src/renderer/services/aiTransport
---

# AI Code Layout, Turn Flow, and MCP Compatibility

This companion reference holds the detailed directory map, end-to-end turn sequence, and MCP runtime compatibility notes moved out of the concise [AI Reference](./README.md) contract.

## Directory map (`src/main/ai/`)

> **Scope note.** Focused subsystem references map the chat / stream pipeline, agent runtimes, and local models. Channel designs cover WeCom and proposed DingTalk integrations; `channels/`, `skills/`, and `mcp/` are mapped below.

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
├── channels/                     ← ChannelManager + IM adapters + security/
├── streamManager/                ← AiStreamManager + listeners + persistence backends
│   ├── AiStreamManager.ts        ← active-stream registry and dispatch owner
│   ├── context/                  ← ChatContextProvider implementations + dispatch
│   ├── lifecycle/                ← chat / prompt-only stream lifecycles
│   ├── listeners/                ← WebContents / Persistence / SSE / channel-adapter
│   ├── persistence/              ← MessageService / TemporaryChat backends
│   └── pipeStreamLoop.ts         ← shared chunk-pipe primitive
├── provider/                     ← provider config, endpoint resolution, custom providers
├── mcp/                          ← McpRuntimeService / McpCatalogService, oauth/, built-in servers
├── skills/                       ← SkillService, SkillInstaller
├── contextBuild/                 ← context-window policy, compression, persisted tool output
├── localModel/                   ← local model catalog, acquisition, installation, utility-process inference
├── tokens/                       ← token estimation and modality profiles
├── tools/                        ← unified tool registry (aiSdk & claudeCode adapters)
├── observability/                ← AI trace adapters (aiSdk / claudeCode), local projection, sinks
├── messages/                     ← UI part → AI SDK part conversion
├── types/                        ← AppProviderId, merged extension types, request types
└── utils/                        ← reasoning / model parameters / options / websearch helpers
```

## How a chat turn flows

1. Renderer command hook or conversation controller sends input via IpcApi `ai.stream.open` (`{ topicId, trigger, userMessageParts, parentAnchorId?, mentionedModelIds? }`).
2. `src/main/ipc/handlers/ai.ts` resolves the caller's managed window and delegates to `AiStreamManager.dispatchCommand`.
3. `dispatchStreamRequest` selects the matching `ChatContextProvider` (persistent chat / temporary / agent session) and returns a `PreparedDispatch`.
4. `AiStreamManager.send(input)` starts a turn (`ActiveStream` + one `StreamExecution` per model) or injects a steer/follow-up into a live turn.
5. Each execution calls `AiService.streamText(request, signal)`, composing `RequestFeature[]` hooks and `Agent.stream(...)`, or routing agent-session requests to `AgentSessionRuntimeService.openTurnStream()`.
6. Executions publish `CherryUIMessage` projections via either `chunks` (`pipeStreamLoop`) or native `messages` (`pipeMessageStream`). See [Stream Manager](./stream-manager.md).
7. On terminal (`done` / `error` / `aborted` / `paused-for-approval`), `PersistenceListener` writes the final message through its `PersistenceBackend`.
8. Renderer reads persisted rows through `useQuery('/topics/:topicId/messages')` and disposes its overlay.

## Plugin market catalog

[PluginMarketplaceService](../../../../src/main/features/plugins/marketplace/PluginMarketplaceService.ts) reads the hosted catalog (`GET /api/plugins`) and keeps the last complete result in main's persistent cache. An entry must be a remote server on a public HTTPS host, a preset in the app or an official plugin ID. Main drops every other entry and validates stored entries again on each read. Without a stored catalog it serves the [built-in entries](../../../../src/shared/data/presets/pluginMarketplace.ts).

The renderer reads entries with `plugin.marketplace.list` and installs one by ID with `plugin.marketplace.install`, so it never supplies a server address. A remote entry becomes an ordinary `mcp_server` row with a `marketplace_id`. A preset row matches its entry by name. For the tools an entry wants confirmed, see [Tool approval](./tool-approval.md).

Each successful tool call on such a server adds one to a count per entry ID in memory. With data collection on and the current privacy policy accepted, [AnalyticsService](../../../../src/main/services/analytics/AnalyticsService.ts) sends `plugin_call` with the ID and the count every five minutes and when the app quits. Withdrawing consent discards unsent counts. Servers from elsewhere are never counted.

## MCP runtime compatibility

The MCP runtime uses SDK v2 and keeps upstream schemas in its catalog. Input validation honors an explicit `$schema` dialect and otherwise uses JSON Schema 2020-12. Model adapters include any JSON `structuredContent` in text without duplicating an equivalent server-provided JSON block; stored results retain their original content and media. V1 bridges used by existing Agent SDKs omit output schemas and expose non-object structured results through JSON text; Main validates original upstream output schemas.

Tools, prompts, and resources share request-scoped interaction hosts and cancellation. Modern stdio responses restore their caller's context by JSON-RPC ID before continuing an MRTR exchange. Interactive Agent sessions resolve a live desktop window at request time; headless turns have no consent host. Main validates form responses and closes pending dialogs on cancellation, timeout, or window closure. URL elicitation requires separate open and confirm actions. OAuth can resume a request rejected by an authentication challenge; unknown network outcomes are not replayed. Catalog/background reads cannot start browser authorization.

[Hosted MCP servers](../plugin/README.md#mount-a-plugins-mcp-tools) use an in-process connection owned by the current plugin activation. The bridge binds the calling Agent and session. On a cold connection it gives capability discovery the usual warm-up budget. The [shared MCP domain](../../../../packages/protocol/src/domain/mcp.ts) defines Cherry’s catalog entries and ownership. The Agent composer passes an `McpSessionOwner` for hosted Skills, Prompts and Resources. It inlines text up to 4,000 characters. Larger or binary resources require a reader in the model’s runtime. Claude Code can follow these references. Pi Durable reports that the reader is unavailable and leaves the draft unchanged. Main resolves the mount again for each lookup and read. Only requests for roots need the session’s effective worktree. Task cards use the session from the surrounding conversation. Main checks that session against the stored job before returning details, accepting input or cancelling a task. Removing the mount revokes outstanding requests, subscriptions and task delivery. A saved server ID alone cannot start a plugin, run a command or select a built-in server with the same name.

The built-in sequential-thinking tool creates a `chainId` for thought 1. Subsequent thoughts must provide that ID; completed chains and closed server instances release their histories, isolated per chain.
