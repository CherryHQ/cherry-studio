---
description: Local CLI agent configuration, native model ownership, protocol drivers, installation reuse, and compatibility verification
sources:
  - src/shared/ai/localAgentUsage.ts
  - src/shared/ai/localAgent.ts
  - src/shared/data/presets/localAgents.ts
  - src/shared/ai/localAgentModel.ts
  - src/shared/ai/agentPermissionMode.ts
  - src/shared/ai/agentSessionRuntimeControls.ts
  - src/shared/ai/promptSuggestion.ts
  - src/shared/ai/agentSessionCost.ts
  - src/shared/ai/executionIdentity.ts
  - src/main/ai/runtime/LocalRuntimeDriver.ts
  - src/main/ai/runtime/acp
  - src/main/ai/runtime/cli
  - src/main/ai/runtime/claudeCode/LocalClaudeConnection.ts
  - src/main/ai/runtime/codex
  - src/main/ai/runtime/cursor
  - packages/agent-runtime-acp/src
  - packages/agent-runtime/src/cliLogin.ts
  - packages/agent-runtime/src/process.ts
  - packages/agent-runtime/src/permissionMode.ts
  - packages/agent-runtime-amp-acp/src
  - packages/agent-runtime-antigravity-acp/src
  - packages/agent-runtime-claude-code/src/localLaunch.ts
  - packages/agent-runtime-codebuddy-acp/src/cli.ts
  - packages/agent-runtime-codex/src
  - packages/agent-runtime-cursor/src
  - packages/agent-runtime-deepagents-acp/src
  - packages/agent-runtime-deepseek-harness-acp/src
  - packages/agent-runtime-grok-acp/src
  - packages/agent-runtime-junie-acp/src
  - packages/agent-runtime-kiro-acp/src
  - packages/agent-runtime-qwen-acp/src
  - packages/agent-runtime-vibe-acp/src
  - src/main/ai/agentSession/AgentSessionRuntimeService.ts
  - src/main/data/services/AgentProviderService.ts
  - src/main/data/db/schemas/agentProvider.ts
  - src/main/data/api/handlers/localRuntimes.ts
  - src/shared/data/api/schemas/localRuntimes.ts
  - src/main/services/cliHost
  - src/main/services/localRuntime
  - src/main/services/localAgentCredentials.ts
  - src/main/ai/mcp/gateway
  - src/main/ai/runtime/LocalSessionCapabilityHost.ts
  - src/main/ai/runtime/localAgentSkillMount.ts
  - src/main/ai/runtime/stdioHttpMcpShim.ts
  - packages/agent-runtime/src/fallbackSystemPrompt.ts
  - packages/agent-runtime/src/mcpEndpoint.ts
  - packages/agent-runtime/src/skillMount.ts
  - packages/agent-runtime-claude-code/src/skillMount.ts
  - src/main/features/apiGateway/routes/internalMcp.ts
  - src/main/services/deepSeekHarness
  - src/main/services/OpenClawService.ts
  - src/main/features/apiGateway/proxyStream.ts
  - src/renderer/pages/localAgents/components/LocalAgentDirectory.tsx
  - src/renderer/pages/localAgents/LocalAgentsPage.tsx
---

# Local Agent Runtime

Agent Services manages local CLI installation, sign-in, models and configuration.
Open it as a standalone page from Launchpad or its pinned app shortcut, or open
it from Settings. Individual tool and agent shortcuts open the selected entry
in Settings, or on the standalone page when opened in a new tab. Legacy
`/app/code` URLs still open Settings. Login, help and feedback links use the
system browser. The conversation sidebar shows
enabled Agents. Local refers to the CLI process, which may call a remote model.
A Cherry model provider is optional.

Each local runtime (`local_runtime`) is a first-class managed CLI/SDK connection
owning its stable UUID, name, optional `preset_id`, `enabled` state, `default_model`,
and `current_provider_id` pointing to an immutable `agent_provider` launch
and credential snapshot. Enabling a preset or custom ACP runtime creates or enables its
`local_runtime` row and, if zero active Agents currently bind to it, auto-creates one default
local Agent so onboarding stays one-click. Every local Agent (`type = 'local'`) is an equal
conversational profile with its own UUIDv4 ID, data directory (`Data/Agents/<agentId>/memory`),
customizable avatar (falling back to `LocalAgentIcon` when untouched), and 1:1
`agent_provider_binding` pointing to a `local_runtime.id` without duplicating credentials or
launch configuration. Every local Agent on a `supportsSessionMcp` runtime receives the full unified Cherry
builtin domains (`workspace` collaboration/management/memory, `schedules`, `files`,
`web-search`, `image-generation`, non-headless `gen-ui`, `extensions` CLI/skill management
excluding remote MCP skills owned by `RemoteMcpSkillsProvider`, plus `knowledge` when bound or
selected) and unified automation (`browser` + `computer-use`) governed by `disabledTools`,
global preferences, and live CLI `permissionMode()`; global skills remain
opt-in (`AgentGlobalSkillService` defaults all local Agents to disabled unless explicitly enabled).
Disabling a runtime sets `local_runtime.enabled = false`, stops active connections and managed
WebUIs, and pauses bound Agents' scheduled tasks without archiving any Agent or its conversations.
Re-enabling restores runtime availability for existing bound Agents without creating duplicates.
Deleting a custom ACP runtime hard-deletes it when zero bindings reference it, or soft-deletes
and disables it while bound Agents remain (auto-pruning once the last referencing Agent is
permanently deleted). Deleting or archiving any local Agent leaves its `local_runtime`,
credentials, and sibling Agents intact. Restore archived Agents from Settings → Archive.

A new task has a managed directory by default. Before the first message, users can
choose an existing project. Changing the directory invalidates the existing
connection and its native resume ID, even if the original connect is still
pending. The first message locks the Agent and directory. Missing project
directories fail explicitly.

Local Code Mate tasks use `agent_list` and `agent_delegate`. Startup removes retired
shell wrappers only when the installed skills are app-owned. User-owned copies
are preserved. The Code Mate plugin lists the conditional CLI skills installed
for matching presets and namespaces. Disabling it hides those skills from Agents
while retaining CLI installations and per-Agent skill choices.

## Ownership and routing

- SQLite stores each managed runtime in `local_runtime`, each immutable launch and
  credential snapshot in `agent_provider` (referenced by `local_runtime.current_provider_id`
  and historical `agent_session_context.local_provider_id`), and each local Agent's binding
  to its runtime (`runtime_id`, per-agent `enabled`, and nullable `model` override) in
  `agent_provider_binding`.
  The preset ID and user overrides are stored separately from the bundled catalog.
  Presets supply the protocol and launch defaults. A custom executable uses ACP. The DataApi
  exposes read-only `/local-runtimes` and `/local-runtimes/:runtimeId` endpoints, and the Agent
  read model exposes the resolved binding as `localRuntime` (including `runtimeId` and
  `runtimeName`). Runtime lifecycle mutations use `ai.local_runtimes.*` IpcApi commands, while
  discovery, checks and session capability reads use `ai.local_agents.*` IpcApi commands.
- The local runtime settings and login commands encrypt credential environment values
  before writing them. Agent DataApi reads expose ordinary overrides. Saving a
  per-agent model override uses the existing Agent DataApi, while
  updating runtime defaults uses `ai.local_runtimes.update` or `ai.local_runtimes.select_model`.
- A session context records its provider snapshot directly in `agent_session_context.local_provider_id`.
  A new context uses the current provider snapshot of the Agent's bound `local_runtime`.
  Changing a runtime's launch target creates a new `agent_provider` snapshot and updates
  `local_runtime.current_provider_id` in place without rewriting sibling bindings; switching a
  Session's provider snapshot or Agent runtime opens a fresh context on the next turn with
  reference-history handoff (`handoff_cutoff_message_id`) from the selected branch, superseding
  the prior context once confirmed. Signing in updates `local_runtime.current_provider_id` in place.
  Resuming an unchanged active context uses the current credentials of its provider. If the adapter
  confirms that the native thread cannot be restored, the next message continues in a replacement
  thread with reference history from the selected Cherry conversation branch.
- `AgentSessionRuntimeService` owns scheduling, approvals, persistence and disposal.
  Session opening, connection checks and model discovery use the same adapter
  table in `LocalRuntimeDriver`. The table loads the ACP, Cursor, Claude Code or
  Codex adapter on demand. Each adapter publishes shared runtime events. Each turn
  establishes a source in its session
  context before publishing addressed text, reasoning, plan and tool updates.
  Selecting an interactive ACP conversation in the active chat view runs lightweight
  background prewarming (`prewarmOnly: true`) once its workspace directory exists on
  disk: it spawns the CLI and completes `initialize` without calling `session/new` or
  `session/load`, avoiding orphan sessions while eliminating cold process startup on
  send (unmaterialized deferred system workspaces skip prewarm). Foreground connection
  startup preempts in-flight background ACP `listModels` and subscription-usage probes
  for the same agent/preset and bounds concurrent ACP handshakes. Read-only history
  uses Cherry’s saved messages. While disconnected, the Composer populates models,
  effort, config options, and permission choices immediately from the persisted
  `local_agent.acp_capabilities` cache (or static permission choices before the first
  connection), persists offline selections, and allows immediate sending; sending a
  turn streams transient `data-runtime-status` stages (`launching`, `handshaking`,
  `resuming`, `rebuilding`, `creating`, `configuring`) in the message list until output
  begins and strips them before persistence. Activation reads the command catalog once
  connected, and retiring the connection drops its cached command descriptions.
  The active view also refreshes Claude and Codex command catalogs through the
  session connection. Codex re-reads Skill metadata when the view becomes active.
  After the last interactive view leaves, a resumable idle connection is eligible for
  the normal idle timeout. Active execution retains its connection.
- CLI-backed adapters share executable and environment resolution in `runtime/cli`.
  The Code CLI service uses the same installation discovery. Runtime packages
  declare the native command rules, and Main provides the installed components,
  resolved environment, and platform operations.
- Desktop Codex and verified ACP chats can share a live process for the same agent,
  installation, working directory, arguments and environment. Gateway bindings,
  executable overrides and unattended launches keep their own process.
  ACP presets that share MCP-enabled sessions reuse a shared process on restore only
  when their declared `capabilities.resumeSemantics.mcpServersMode` is `replace`;
  `merge`, `reuse` and undeclared presets restore in a fresh process.
  Codex supplies each browser lease through the thread's HTTP MCP headers and URL.
  When a server has used thread MCP, restore in place only if the server reports
  the thread is unloaded. Otherwise the desktop starts a separate server to prevent
  reuse of a previous browser credential.
  OpenCode 2.4.5 shares a same-name MCP registration across chats in a directory,
  so OpenCode chats with an active `cherry_studio` Session MCP Gateway require isolation. Copilot, Goose, Kimi,
  MiniMax and Qwen accept separate HTTP MCP servers per session. Each session MCP
  lease gets a unique server name in Antigravity and Mistral Vibe. This prevents
  automatic aliases in Antigravity and failed calls in Vibe. The ACP CLI
  preset declares this capability in `processSharing`. Unmarked presets, Claude
  Code and native Pi RPC stay isolated.
  Native session IDs route events and approvals. Compatible shared ACP transports
  retain a short idle linger window (120 seconds) after the last chat closes so
  subsequent chats reuse the warm process; settings changes and shutdown retire
  lingering and prewarmed processes immediately. A disconnected process is never reused.
- Cursor SDK objects and Pi Durable
  Harness instances use in-process leases. A lease covers the native resource even
  when the host releases individual thread handles.
- ACP chat and Settings use separate entries in `@cherrystudio/agent-runtime-acp/v1`.
  Chat binds prompt, configuration, cancel and close to the native session ID. Checks
  and sign-in only perform the handshake and the requested authentication. Model
  discovery opens a temporary session, reads its reported catalog and closes it when
  supported. Settings connections expose no host files, terminals or browser MCP.
  The ACP package uses the common Node launcher for chat and Settings. The launcher
  starts the process, terminates its process tree on shutdown and waits for exit.
  Main releases desktop leases and reads history from Cherry's archive.
  For a harness with its own ACP adapter, settings and launch read its CLI declaration
  from the same package. Main binds desktop services in `acpPresets.ts`. The adapter
  translates the native model, permission and session formats it supports.
- Codex chat and Settings share the [Codex App Server launcher](../../../../packages/agent-runtime-codex/README.md).
  Main resolves the executable with the same component selection used by installation and passes
  the workspace and environment. The Codex package assembles the stdio command,
  starts it with the common Node launcher and owns the server. Connection checks only initialize, and model discovery
  follows the catalog cursor. Chat opens or resumes the thread. Main supplies attachments and browser
  access, routes approval decisions and publishes incremental updates to the Cherry run.
- Local Claude Code and built-in Claude Code share the Claude Agent SDK session reader,
  incremental message projection and native history. Local sessions use the selected CLI,
  workspace and account configuration. When discovery finds no Claude CLI, Agent Services
  and Code CLI can use the verified executable already downloaded for the built-in
  Claude Agent SDK. The Claude runtime package derives SDK
  spawn options from that installation for both chat and Settings. The desktop process
  manager uses the common child launcher and tracks diagnostics and exit for the SDK. Permission mode
  and effort apply to the current query. Settings reads the initialization catalog
  without sending a message or creating a transcript.
- Streams use `runtime:<agent-id>` as execution identity. It belongs to the stream.
  Persisted messages retain author and native model attribution when available.
- Cursor uses the bundled TypeScript SDK for login, model discovery and session recovery.
  In the Cursor agent settings, sign in through the browser or enter a Cursor API key.
  Cherry verifies the key before saving it as `CURSOR_API_KEY` in the local agent
  configuration. Model discovery and sessions use the configured key ahead of
  the shell environment and SDK browser credentials. A successful browser sign-in
  removes the key saved in the agent settings.
  The Agent stores the selected SDK model ID and passes it to both create and resume.
  Both use the session workspace as the SDK's local working directory. Cursor supplies the
  selected model's standard tools and enforces their native permissions, including file
  edits, deletion and shell execution. Cherry can supply a per-agent `CURSOR_API_KEY`.
  The native shell uses the SDK environment. Cherry requests Cursor Auto-review and passes
  the selected Agent or Plan mode with each turn. The optional browser MCP endpoint keeps its
  session-scoped lease. Recovery uses the SDK agent ID. [Cursor SDK documentation](https://cursor.com/docs/api/sdk/typescript)
- For CLI-backed routes the CLI owns authentication, project settings, MCP and Skills. Local turns use
  native resources and controls. Main rejects Cherry knowledge scopes for these turns.
- Native CLI login uses the shared stdio process capability. The desktop forwards
  device codes and login URLs. Each harness declares its account status command
  and output format.
- Each local protocol connection (`LocalClaudeConnection`, `CodexSessionHost`, `AcpConnection`, and
  `CursorConnection`) owns a `LocalSessionCapabilityHost` that acquires at most one stateful
  Streamable HTTP Session MCP Gateway lease (`cherry_studio`, or `cherry_studio_<shortHex>` under
  ACP `unique-session-mcp`) from `ApiGatewayService (surface: 'internal')` at
  `/v1/internal/mcp/:leaseId`. That endpoint is unreachable on `surface === 'public'` and OpenAPI
  docs, accepts only matching `mcp-session` scoped tokens, and operates independently of
  `feature.api_gateway.enabled`. When a session has no active Cherry capabilities, no listener or
  lease is created.
- `SessionMcpGateway` composes up to six providers (`BuiltinDomainProvider`, `AutomationProvider`,
  `RedactionProvider` on non-headless ACP sessions, `ExternalMcpProvider`, `RemoteMcpSkillsProvider`
  exposing `list_mcp_skills` / `load_mcp_skill` / `read_mcp_skill_file` on demand when attached
  external MCP servers publish enabled skills, and `SkillsProvider`), enforces a dynamic
  wire tool name budget (`<= 44` chars on `cherry_studio`, tightened automatically under longer ACP
  `unique-session-mcp` suffixes so `mcp__<wireServerName>__<wireName>` stays `<= 64` chars) with
  SHA-256 truncation and O(1) reverse display lookup, aggregates provider `instructions` into the
  outer `initialize.instructions` (250 chars/section, 2,000 chars total), forwards `onProgress`
  through a unified `GatewayCallWaitTimer` (50s idle / progress reset / 10m hard ceiling), and runs
  a single unified `tools/call` approval gate (Plan, headless, live `disabledTools`, manual approval
  using resolved display names). Gateway exposure is driven by each runtime preset's declared
  `mcpToolDiscovery` capability via `resolveGatewayCapabilityTier`: presets declaring
  `nativeCodemode: true` (OpenCode) use `'flat'` so the CLI's native Code Mode sandbox wraps tools
  directly without double-codemode nesting; presets declaring `nativeToolSearch: true` (Claude Code
  unless effective `ENABLE_TOOL_SEARCH=false`, and Qwen Code) use `'native-ts'` so native client
  ToolSearch indexes tools with `alwaysLoad` hints; and all remaining runtimes (Codex, Cursor,
  other ACP presets, and Claude Code with `ENABLE_TOOL_SEARCH=false`) use `'on-demand'` and
  automatically fold catalogs above 10 tools behind `tool_search` (powered by
  `@earendil-works/pi-codemode` Okapi BM25 over
  names, descriptions, and `$ref` input schemas, returning compact TypeScript signatures),
  `tool_invoke`, and `codemode` (QuickJS WASM sandbox via `@earendil-works/pi-codemode` with
  `api()`/`searchTools()`/`describeTool()`/`describeNamespace()` discovery globals, per-session
  `store()`/`load()`, pause-aware `GatewayCallWaitTimer`, and `codemodeSection` namespace
  directory in `initialize.instructions`), keeping core tools flagged with
  `_meta['anthropic/alwaysLoad']` and `_meta['antigravity/alwaysLoad']` inline so catalog churn
  preserves prompt prefixes and Codex `approvedTools`; both `tool_invoke` and nested `codemode`
  calls re-enter the same approval gate (with `input_required` continuations directing scripts to
  `tool_invoke`). `SessionMcpGateway` also forwards bidirectional `elicitation/create` prompts
  (pausing the call idle wait timer while waiting for user input) and modern `input_required`
  continuations with `[<serverName>] ` prefixes.
  `unwrapCherryGatewayToolName` restores canonical `mcp__<domain>__<tool>` identities (mapping
  `redaction` to `app` and supporting `mcp__`, dot, and colon variants) for stored `disabledTools`
  rules and built-in UI cards, with `projectBuiltinToolCall` falling back to
  `resolveToolDisplayInfo` for truncated external or suffixed built-in wire names. Codex receives
  `approvedTools` from the active lease and triggers `'rebuild'` in flat mode if SSE hot-reload
  introduces a wire tool absent from its startup `approvedTools` set; ACP
  auto-delegation (`isCherryGatewayWireTool` delegating to `@cherrystudio/agent-runtime`) allows
  only `kind === 'other'` tools carrying an explicit prefix for that session's
  `gatewayWireServerName`.
- When an ACP harness lacks HTTP MCP support or Codex runs behind a SOCKS/bare `ALL_PROXY` proxy,
  `stdioHttpMcpShim.ts` bridges stdio to HTTP, disables `NODE_USE_ENV_PROXY`, opens a `GET` SSE
  stream after `initialize` to forward `notifications/tools/list_changed`, tracks `Last-Event-ID`
  (emitting a self-healing `notifications/tools/list_changed` on reconnect), backs off on transient
  drops while stdin remains open, and sends best-effort `DELETE` on stdin EOF/exit.
- Browser and desktop automation for local Agents follow the same unified contract as built-in Agents:
  the global preferences (`app.browser.agent_control.enabled`, `app.computer_use.agent_control.enabled`),
  per-agent opt-out via `mcp__browser` / `mcp__computer` in `disabledTools`
  (`isHostBrowserControlAllowed` / `isHostComputerUseAllowed`), live CLI `permissionMode()` for
  automatic read-only browser isolation and desktop-control suppression in `plan` mode plus live
  `computerApproval.bypass` propagation in `bypassPermissions` mode. Headless scheduled tasks
  omit automation injection, and OpenClaw's ACP bridge declares `supportsSessionMcp: false` (omitting
  the session MCP gateway altogether because it rejects per-session `mcpServers`). An ACP adapter
  must register the supplied `cherry_studio` MCP server to use gateway tools; the bundled Pi ACP
  bridge receives the MCP descriptor, but registering that descriptor with Pi on session creation
  and resume remains pending in `pi-acp@0.0.34`.
- For every local Agent, `AgentEditDialog` exposes a read-only runtime badge with a direct
  **Runtime settings** button (`/settings/local-agents?id=<presetId|runtimeId>`), an editable
  avatar (defaulting to `LocalAgentIcon` when untouched), unified built-in tool toggles (including
  Browser Control), and independent per-agent `model` override controls.
- Harness-owned capabilities live in `packages/agent-runtime*`: browser-safe preset declarations
  (`skillMount`, `mcpToolDiscovery`, `supportsSessionMcp`, `supportsTurnEnvVars`, `isolateProjectConfigEnv`),
  `RuntimeMcpEndpoint` / strict wire-name matching & normalization, attached Skill prompt appendix
  and `/skill:*` expansion (`commands.ts`), `FallbackSystemPromptTracker` and
  `SkillMountHost` / `CliSkillMountAdapter` (`./stdio`), Claude's `claudeSkillMountAdapter`, and
  `localClaudeOptions({ isolateProjectConfig, plugins })`. `localAgentSkillMount.ts` stays strictly
  preset-blind and reuses `unlinkNestedSymlinks` from `agentDataDirectory.ts`.
- Claude Code mounts attached Cherry skills via a side-effect-free `--plugin-dir` snapshot under
  `skill-mounts/<sessionHash>` (removed on permanent session deletion including trashed sessions,
  and swept by `agentOrphanSweep.ts`). Codex, ACP, and Cursor never use `home-overlay` for skills.
  Shared `/skill:*` prompt expansion runs across `send` and `steer` independently of gateway tool
  registration, while actual gateway `SkillsProvider` tool access requires `supportsSessionMcp`
  and adapter registration of the supplied `cherry_studio` server (so OpenClaw omits the gateway
  entirely via `supportsSessionMcp: false`, and bundled `pi-acp@0.0.34` cannot invoke gateway
  skill tools until upstream MCP registration lands).
- `reconcile()` splits `launchProfileSignature` (`instructions`, `memoryOverride`, `env_vars`,
  `language`), `gatewayCapabilitySignature` (persistent
  `agent.knowledgeBaseIds`, active `mcps`), and `skillSignature` (enabled Skill IDs).
  `SOUL.md`, `USER.md`, `memory/FACT.md`, `disabledTools`, and ephemeral turn-level KB selections
  are excluded from all three restart signatures (`SOUL.md`, `USER.md`, `memory/FACT.md`, and
  `disabledTools` trigger zero restarts). Ephemeral
  turn-level KB selections update the live gateway in place via
  `LocalSessionCapabilityHost.syncSelectedKnowledgeBaseIds` when a gateway is already mounted and
  `kb_*` tools are already advertised or hot-reloadable over SSE, but still return `'rebuild'`
  when KB access requires acquiring a missing gateway (on a `supportsSessionMcp` runtime) or
  exposing previously unadvertised `kb_*` tools without an active SSE subscriber.
  `gatewayCapabilitySignature` changes push `notifications/tools/list_changed` when an active
  gateway has an open `GET` SSE or modern `POST subscriptions/listen` subscriber (and the
  deterministic catalog digest changed), and fall back conservatively to `'rebuild'` otherwise.
  `skillSignature` changes refresh dynamically on `mcp-gateway` runtimes (including `0 -> >=1` and
  `>=1 -> 0` transitions) when `hasSkillBridge` is enabled and an active gateway SSE subscriber
  exists; dynamic `<attached_skills>` appendices are injected per turn with persisted
  `injectedSkillsHash` deduplication rather than baked into `systemPrompt`. Missing SSE subscribers
  and `native-plugin` runtimes (Claude Code `--plugin-dir`) return `'rebuild'`.
- `LocalAgentMcpBridgeService` is retired and removed; all session-scoped MCP capabilities flow
  through `ApiGatewayService` and `SessionMcpGateway`.

When the active connection binds a native steer, the session scheduler saves the input
against that connection's context before submitting it. Explicit refusal permits the
same input to fall back to the next turn. Missing receipts retain the original binding.
Codex confirms placement from its native user item echo. Stop withdraws input that
is still being prepared. When Grok starts its own follow-up, Cherry preserves the
order of its private turn events and standard ACP content.
Composer holds unsent drafts and sends native follow-ups directly when the current
connection offers a durable queue.

The Composer checks the active runtime's slash-command catalog before sending.
Codex can execute a control or open a native turn. Claude and ACP can receive
commands through native input. Cherry stores replies that arrive through the
runtime turn and omits the original command from conversation messages and input recall.
Planning requests written as `/plan` followed by a task use ordinary message admission.
When available, `/compact` uses standalone native compaction and refreshes context
usage after the matching receipt. Claude, built-in Pi and Pi Durable accept compaction instructions.
ACP sessions can report a completed compaction during an ordinary turn or a catalog command,
including when the runtime sends completion without a progress update. Cherry renders the resulting
marker in the timeline.
Hover or focus a timeline marker that carries a retained summary to open its Markdown preview.
Claude Code reads the summary associated with its native boundary. Cursor supplies the summary through
its SDK. The bundled Pi ACP bridge forwards the native summary as an ACP compaction update.
Other ACP peers supply the preview through compaction updates or summary chunks, including during
a native compact command. A receipt with no user-displayable summary produces only a marker.
Each local preset and built-in runtime declares its `compactionSummary` capability. An
`available` runtime has a known summary source. An `if-reported` runtime, including a custom
ACP executable, depends on the peer's updates. An `unavailable` runtime has no readable
summary source. The active session publishes this declaration independently of its compact
control. A timeline preview uses the text retained on that specific marker.
Antigravity routes bare `/compact` through this path. It confirms completion through an ACP update
or a matching new checkpoint in the local CLI's default native conversation store. It shows the
timeline marker without token savings when the runtime has not reported the compressed context size.
An Antigravity command with follow-up text goes through the ordinary message path.

The Composer inserts Skills as tokens and admits them as ordinary user messages.
Each harness identifies its Skills using its native catalog, using fields such as
ACP metadata or a reserved invocation prefix. Codex turns the invocation into
a structured Skill input. ZCode recognizes the published `$<name>` as a Skill and sends `/$<name>` over ACP.
The ACP command format also permits entries without a type.
Every local preset declares where its Skill identity comes from and how it is invoked.
When a preset cannot confirm Skill identity, its ACP commands use ordinary command handling.
Grok Build distinguishes Skills, workflows, and plugin/user commands using ACP metadata: Skills insert Skill tokens, while workflows and plugin/user commands (even without arguments) route through ordinary user-message admission.
Across the remaining ACP harnesses (such as Amp, OpenCode, Kilo, Qwen Code, CodeBuddy, Copilot, OMP, Kimi, Devin, ZCode, Command Code, AtomCode, Maki, Mistral Vibe, and MiniMax), verified built-in prompt/workflow commands also route through ordinary user-message admission (and mode/compaction commands with arguments use `argsAsMessage`), while session controls stay on the command route.
OpenCode and Amp offer namespaced selections from their native Skill catalogs.
Cherry requests the selected Skill by name through the runtime's own Skill tool.

For Cursor, Cherry completes `/skill:<name>` from `.cursor/skills` and
`.agents/skills` in the workspace and user home. On send, Cherry resolves the
current descriptor and asks the Cursor SDK agent to read it using its existing
tool permissions. ACP sessions get Skill commands from the harness catalog.
Antigravity advertises Skills and controls with the same slash syntax. Its adapter keeps
known session controls (such as bare `/compact` and `/plan`) on the command route, while built-in
task/prompt invocations (such as `/swarm`, `/teamwork`, and `/grill-me`, even without arguments)
and other advertised Skills route through ordinary user-message admission. Antigravity receives
the original invocation and expands its Skills and tasks natively.

### Models and configuration

Agent Services offers native models and Cherry models through the unified gateway.
For ACP, a native selection in Agent Services saves the Agent's launch preference.
The conversation picker renders cached native choices from
`local_agent.acp_capabilities` (keyed by a non-secret SHA-256 launch fingerprint,
stripping `liveOnly` options and capped at 64 LRU entries) alongside configured
gateway models while disconnected, and persists offline selections to reconcile when
the live session opens. Management-page model refreshes (`ai.local_agents.models`)
seed or update cached models while preserving verified permission/config metadata;
sign-in, sign-out, failed checks, version changes, CLI install/upgrade/uninstall, and
disabling an Agent invalidate stale cached capabilities and broadcast fresh idle
views to open conversations. Manual Re-detect (`ai.local_agents.detect`) bypasses
`BinaryManager`'s 30 s `mise ls --json` cache. Adapters that expose their native
catalog separately can load it when the session only reports its current model.

A Cherry model default belongs to the Agent's provider binding. Selecting,
switching or clearing it writes no CLI file and neither starts nor enables the user-facing API
Gateway. Agent Services offers Cherry models only for presets with an entry in
the launch-binding table (`getLocalAgentLaunchBinding`) and for DeepAgents and
Junie. Factory Droid, Poolside, Hermes and MiniMax Code offer none.

Every process Cherry spawns for that Agent binds the model at spawn: chat
sessions, scheduled tasks and Cherry-launched terminals. Catalog, account and
sign-in probes run without a binding. Main resolves the model and obtains a
credential from the internal loopback gateway that authorizes only the chat
routes and that model, attributed to the session. The preset's binding then
hands the connection to the CLI without touching the user's files:

- Claude Code receives the model credential through SDK initialization in
  sessions and a private `--settings` file in terminals. For sessions, Cherry
  checks the selected executable with `--version` before sending credentials.
  Browser MCP requires 2.1.326 or later and a Cherry model requires 2.1.327
  or later. An older or unrecognized version stops the launch with the
  minimum version shown. Sessions using neither feature skip this check.
- Codex receives `-c` overrides that select a Cherry provider and read its key
  from the child environment.
- OpenCode and Kilo receive generated configuration through
  `OPENCODE_CONFIG_CONTENT` and `KILO_CONFIG_CONTENT`, merged into any value the
  Agent already passes.
- goose and GLM receive the generated connection as environment variables
  through their preset launch hook.
- The other presets get a per-launch overlay home behind their documented home
  variable. The shared configuration adapters render the CLI's files there from
  the user's current files plus the Cherry provider. Every other entry links to
  the user's home. When the launch ends, entries the CLI created move to the
  user's home, and files it replaced or deleted are applied only while the
  user's file is unchanged. Generated files are discarded.
  `LocalAgentOverlayService` reconciles overlays left by an abnormal exit at
  startup. A launch fails before writing anything when the home variable would
  leave a generated file outside the overlay, for example when
  `CLINE_DATA_DIR` overrides `CLINE_DIR`.

The credential and overlay are released when the session or task ends.
Terminals keep their binding until Cherry stops. DeepAgents and Junie apply the
Cherry model when the ACP connection opens. Junie reads a connection-local model
profile that references the credential through the child environment.

Claude Code and Codex native model selections are Cherry chat overrides.
Use native configuration clears the override and lets the runtime resolve the
model for the next connection. Claude's native Default entry remains a selectable
model alias. Cursor displays its `auto` and `default` aliases as one Auto option.
An Agent without a model override uses Auto. The separate Cursor Router
(`auto-smart`) retains its catalog entry.

Requests that use the public gateway key keep their provider usage records with
no session association.

For Grok Build, a Cherry model also binds the native `session_summary` and
`prompt_suggestion` roles. User-pinned roles keep their own model. The launch
credential also authorizes the dedicated summary Chat Completions endpoint,
including when the primary conversation uses Responses.

Without a Cherry chat override, new chats, terminal sessions and managed WebUIs use the native default. Model
arguments, environment and project settings can override it. Open sessions keep
their current model. Newly opened ACP sessions apply the saved Agent preference
when supported. On restore, an ordinary Agent preference leaves the native
current model in effect when the runtime reports one. A Cherry model binding
applies its model.
Presets without an applicable model control follow their CLI default.

Presets with native files use the shared **CLI configuration files** editor,
which opens without a Cherry model selection. DeepAgents instead uses launch
arguments and environment. DeepSeek Harness and Hermes require their managed
service to stop before editing. Raw edits retain native file formats, check for
concurrent edits and synchronize only Agents using the same configuration root.
They never change an Agent's Cherry model selection.

### WebUI and managed gateways

The WebUI start/stop control manages a Cherry-owned process. **Open WebUI** opens
the running service in a separate action. External services are open-only.

- OpenClaw pairs a native Gateway with its ACP bridge. Chat leases share the
  Gateway and keep it alive until the last lease closes. Explicit WebUI use
  retains the service. Cherry reuses healthy external Gateways and stops only
  process trees it owns. Explicit Gateway URLs and native state/config overrides
  bypass automatic management. Password sign-in uses OpenClaw's own page. Token
  sign-in can use a Dashboard bootstrap.
- OpenClaw uses the selected model from its managed configuration. The Cherry
  gateway option writes no provider or credential to `openclaw.json`. Each
  Cherry-owned Gateway reads a private copy of that file with the gateway
  provider and a credential scoped to its process, released when it exits.
  Changing the gateway model restarts the Gateway. On exit, Cherry removes
  scoped entries from OpenClaw's `agents/*/agent/models.json` cache and copies
  config edits made through OpenClaw back to `openclaw.json`, unless that file
  changed meanwhile. Use this option while Cherry is running; requests record
  provider usage. User-edited
  conversation names take precedence over bridge UUIDs and technical titles. Cherry
  prefers `session/load` because the bridge may lose UUID mappings across restarts.
  Native database failures surface `openclaw doctor --fix` guidance.
- DeepSeek Harness uses `dsh --profile acp`. The managed ACP, WebUI and headless
  profiles share the home `cordis.patch.yml`. Retained catalogs support resuming
  sessions after `settings.yaml` migrates. Credentials, settings and profile
  patches share write and rollback checks. Explicit `DSH_HOME` uses its own
  profile. Managed tasks connect on first send, so the model remains editable
  until then.
- A DeepSeek Harness gateway selection writes no route or credential to the
  DSH home. Each WebUI or ACP process gets a `--patch` overlay rendered from the
  user's current files and a credential scoped to that process, or to its
  session for ACP, released when the process exits. Only an explicitly chosen
  agent preset is written to `settings.yaml`. A gateway model needs the default
  ACP profile. Direct provider selections still write the DSH home.
- The ACP overlay includes the available gateway model catalog so an existing
  session can resolve its previous model during resume. Selecting a model
  already advertised by the connected process applies it through ACP between
  turns, alongside the session credential's model authorization. A model
  outside that catalog requires a fresh launch.

## Installation and connection

The [preset catalog](../../../../src/shared/data/presets/localAgents.ts) and
[installation recipes](../../../../src/main/services/cliHost/installRecipe.ts)
own executable names, arguments and package sources.

- Discovery favors system commands and user-directory entries over legacy mise
  shims. It resolves symlinks to preserve managed ownership and checks executable
  names and aliases. Explicit overrides take precedence and fail without fallback.
  Launcher resolution repeats on each connection so upgrades use the current path.
  Installed DeepSeek versions without an ACP profile are skipped when identified.
- Managed commands use Cherry's binary environment. System commands keep the shell
  environment. Explicit overrides apply last and participate in executable lookup.
  Windows matches environment keys case-insensitively. Arguments stay structured
  and logs and DataApi devtools redact argument and environment values.
- Agent Services remains system-first and uses system package managers, official
  installers or registry archives. It rejects package manager targets inside
  Cherry-managed paths, and refuses a registry archive without a `sha256` digest
  before downloading it. When system `npm` is absent or rejects an npm Code CLI
  preset with `EBADENGINE` (and `systemOnly` is not set), installation falls back
  to `BinaryManager.installManagedNpmCli()` on Cherry's isolated Node 24 runtime
  while keeping `--engine-strict` (`NPM_CONFIG_ENGINE_STRICT=true`); those managed
  npm Code CLIs also support in-place upgrades and removal through `BinaryManager`.
  Version checks include installations below the runtime's ACP minimum. A newer
  package release is shown even when the active package manager cannot upgrade
  the detected executable in place.
  Existing mise installations can be reused and removed. See
  [BinaryManager discovery rules](../binary-manager/README.md).
- CodeBuddy installs its published `@tencent-ai/codebuddy-code` package and uses
  its `--acp` entry point. The Pi package assembles the bundled bridge command with
  the installed `pi` executable. Pi terminal sign-in uses `pi` directly. OMP requires
  Bun 1.4.4 or newer. Amp chat requires both `amp-acp` and `amp`. Amp terminal,
  CLI sign-in, and subscription usage use `amp` directly. ZCode requires a separate native executable.
  The [DimAgent package](../../../../packages/agent-runtime-dimcode-acp/src/cli.ts)
  declares the `dimcode` npm distribution and the `dim acp` command.
  Sign in with `dim auth login`. Configure a custom model provider in the
  native terminal with `/connect`.
  Muse Code installs the official binary for the host platform from the ACP
  Registry and runs `muse acp` with the runtime's ACP flag. Sign in from Settings
  by confirming the device sign-in link, run `muse login` in a terminal, or
  provide `META_API_KEY`.
  Maki installs with its official script. `maki acp` exits at startup until a
  model provider is configured, so run `maki auth login` in a terminal or provide
  a key such as `ANTHROPIC_API_KEY` before checking the connection.
  Antigravity requires the official CLI with ACP support (v1.5.0 or later).
  Chat, connection checks and model discovery use `agy acp`. DeepAgents checks its Anthropic
  and OpenAI provider packages even when reusing its adapter. Kiro supplies
  its official installer and executable identity. Mistral Vibe supplies its
  `uv` install plan. Installation fails
  if a required dependency is missing after setup.
- Upgrades keep old managed resources for running terminals. Uninstall rechecks
  the confirmed installation and ownership of each component, verifies removal
  and reports partial failures. Shared runtimes, credentials, settings and
  conversations are preserved. Source-installed Hermes uses its native updater
  and data-preserving uninstaller. Installations with unverified ownership leave
  running sessions and WebUIs open and require the original installer or manual cleanup.

Passive discovery never starts the CLI. Check/enable performs a bounded handshake
without prompting the model or starting login. Discovery reports the installed
CLI version. A failed or incomplete discovery keeps the last known availability
visible. Retry checks availability again. The directory offers installation once
discovery confirms that the CLI is absent. The handshake reports the version
supplied by the protocol peer.
`protocolInfo` records handshake,
session and prompt stages as each succeeds. Available tools, controls and resume
behavior depend on the connected CLI. Authentication and known timeouts have
separate recovery flows. An incompatible managed CLI can be kept alongside a
system install.

Terminal launch uses the native interactive command with a selected directory and
terminal application. Agents share the last launch directory and removable recent
directories. Each tool remembers its own terminal application.
A missing directory blocks launch. macOS starts terminals through an owner-only
script that removes itself before running the CLI. Failure, shutdown and expiry
clean up unused scripts.

### CLI sign-in

Agent Services reads the native account where the runtime supports an account
query. It repeats the query after sign-in and when the window regains focus. The
account menu shows any identity or workspace returned by the runtime.
Antigravity uses a successful authenticated live session as its sign-in signal.

The sign-in dialog offers the runtime's supported CLI and ACP flows, then
refreshes the catalog on success. The CLI owns its native credentials. Cherry
saves environment overrides explicitly entered for the selected Agent. A
credential that belongs to a model provider is configured through that provider.
Qoder and Qoder CN each use their own installation and account.
TRAE CN signs in through `traecli login`. TRAE CLI 2.0 requires the TRAE
Enterprise Flagship plan. Copilot, Command Code, and Auggie use their native
terminal login commands. MiniMax waits for `mcode login` to complete. Vibe
checks the active credential through its ACP status operation. ZCode signs in
through the native CLI selected by the bridge.
Antigravity can sign in from the terminal with `agy acp --login` and reuses the
CLI's saved credentials in ACP sessions. Explicit overrides retain their command.

Login prompts are sent to the window that started the request. The five-minute timeout, cancellation, program changes, panel closure and app
shutdown release the owned login process. Late results cannot save credentials or
report success. A failed post-login catalog refresh is shown on the Agent card
and can be retried. Errors from a Cherry gateway provider retain that provider's
recovery link.

### Subscription usage

Agent Services shows account identity and login actions for the selected provider.
Session Details reads quota when opened or refreshed if the session's effective
provider and route support it. It displays the
windows and balances supplied by the account adapter. When the adapter reports
model groups, each group has one heading above its quota windows.
Cursor reads the plan and current billing period using the Agent's effective SDK
credential. Browser sign-in uses the SDK's existing saved login. The quota reader
uses Cursor's production account service and discards results if the login changes.
Amp reads its native balance command. Factory reads billing limits
with a configured Factory key. OpenCode Go uses the installed CLI's active
service account key when a Go model is selected.
Muse Code reads its native usage command on supported versions. Kiro reads the
active browser session's credits without opening a chat or refreshing credentials.
MiniMax Code reads Token Plan quota with the official API key for the live model.
Qwen Code's console quota commands require a separately authenticated console account.

The probe checks the selected account without sending model input. Some CLI
versions and account routes lack a supported quota source. Cherry gateway models
use their provider's account. Conversation statistics continue to show turn usage.

## Protocol behavior

| Driver | Resume identity | Model control | Approval protocol |
| --- | --- | --- | --- |
| Claude Code | SDK session ID | SDK model catalog or CLI default | SDK `canUseTool` |
| Cursor SDK | Local SDK agent ID | SDK model catalog or Auto | Cursor native tool permissions and Auto-review when available |
| Codex | App Server thread ID | `model/list` or CLI default | Native decisions and permission requests |
| ACP | ACP session ID | Model config option or legacy `session/set_model` | Original option IDs and scopes |

### Session controls

ACP `configOptions`, including an empty list, takes precedence over legacy modes.
If the agent advertises new controls during a legacy mode change, its update stays
authoritative when the pending `session/set_mode` request completes.
Model config options similarly take precedence over the legacy model interface.
Unknown option types are ignored. Known labels are localized and native IDs and
custom text are preserved. A model absent from a non-empty catalog fails
explicitly. For Qwen, MiniMax and Hermes, Cherry maps provider-configured defaults
to advertised ACP IDs. CLIs with config-file-only model selection use the
configured default.

The Settings picker reads the installed runtime's catalog. The ACP Composer
populates model and effort choices immediately from `local_agent.acp_capabilities`
while disconnected (or shows connection/loading status before the first cached run)
and reconciles offline selections once the live session opens. Standard ACP
configuration responses or updates confirm the new model and its effort. A successful
legacy setter acknowledges the requested model. The Composer distinguishes missing
authentication, an empty catalog, a single current model and an unavailable model
operation.

Codex uses paginated `model/list`, Claude reads SDK initialization, Cursor uses
`Cursor.models.list()`, and Grok uses `_x.ai/models/list` when available. Ordinary
ACP opens a dedicated probe session and reads the advertised model selector or
legacy model list. Each catalog entry carries its own advertised effort choices.
A standard ACP probe can associate `thought_level` with the reported current
model. Pi ACP's legacy thinking modes follow the same rule.

Ordinary ACP conversations render cached permission choices immediately when
available and fall back to static permission modes before the first live connection;
live sessions reconcile the saved `permission_mode` on connect and passively refresh
the capability cache. When cached capabilities confirm that an agent supports
`bypassPermissions` only via launch flags, Cherry launches directly with those flags
instead of performing a two-step restart.
The permission menu, Plan Mode, and Shift+Tab save the same Agent configuration
field, `permission_mode`. A session maps that setting to its own supported native
choices before it admits a new turn. When several native choices map to one level,
the first advertised match represents that level. Idle connections apply changes
immediately. A running local turn uses its current permission until the next turn.

The connection publishes its confirmed native permission, effort, and other
configuration controls. Cursor reads the active model's effort parameter from
the SDK catalog and applies it on the next send. ACP uses its advertised effort
options. Pi ACP also accepts its legacy thinking modes, and Grok can set effort
on a model reported by its legacy catalog. A reconnect validates saved effort
against the live control and model before applying it.

Full Access requires confirmation. Shift+Tab toggles the advertised Plan or
read-only mode and exits to a safe working mode. Each local preset also declares
its `promptSuggestion` capability (`sdk` for Claude Code, `acp` for Grok Build and
Qwen Code, `unavailable` for other presets and custom ACP executables, and `retired`
for retired presets), and active sessions publish the effective declaration in runtime
controls.
Prompt suggestions stay disabled when the declaration is `unavailable` or `retired`,
or while the Agent configuration or the live session requires Plan mode.

### Approval and content

- Codex approval requests can inherit command, directory and file-change details
  from the matching item. Request fields take precedence. Item completion or the
  next turn clears those details. Codex retains the specific permissions granted
  for a session. Further permission requests require another decision.
- ACP tools merge updates by native call ID. Standalone approval cards settle
  independently. Client file writes require approval. A delegated terminal creation
  needs its own approval or an explicit session grant under the default policy.
- The Antigravity adapter interprets question requests, warning metadata and
  session-scoped approval options. Main owns the approval lifecycle and records
  Cherry grants. Selecting Cherry's session grant replies with the offered
  native one-time approval ID.
- Runtime packages declare permission choice semantics and application timing.
  Claude and standard ACP controls update the live session. Codex and Cursor
  apply their selection on the next turn. DeepSeek Harness applies it at launch,
  so changing it closes the idle connection and the next open uses the saved
  value.
- The ACP adapter annotates the session's actual choices. The Composer uses
  those annotations for its permission menu, risk confirmation and Plan
  shortcut. Separate sandbox controls appear in the permission menu. Other
  live controls appear under Agent settings in the input QuickPanel. Model
  defaults belong in Agent Services. A label can trigger a risk confirmation but cannot
  authorize a host operation.
  Terminals are connection-owned and working directories provide no OS isolation.
  A command path with spaces runs directly when it resolves to an executable.
  A legacy command string without an argument array can run as approved shell input.
- ACP sessions without a verified approval control or multiple verified approval choices use Cherry's shared
  permission menu for Ask Before Acting, Auto-accept Edits, and Full Access. Cherry
  saves the choice on the Agent. Auto-accept Edits covers writes within the
  workspace. Full Access selects native single-use approvals when available and
  skips Cherry's delegated file and terminal confirmations. Native restrictions,
  read-only mode, structured questions and unattended execution keep their own policies.
  When an ACP harness exposes a verified Plan and a default working mode,
  Plan Mode in the input quick panel and Shift+Tab switch between native Plan and the working mode.
- Copilot exposes separate workflow and approval controls. The permission menu
  changes `allow_all`, and Plan Mode changes the workflow. Junie exposes
  `brave_mode` and a separate workflow. Kiro maps Supervised to the default
  permission level and Autopilot to Auto. Cline exposes a session boolean for tool
  auto-approval alongside Act and Plan. Antigravity uses the approval choices
  advertised by the active session. When Plan Mode is available, its native `/plan`
  command remains available through typed completion. MiniMax's process-scoped
  `permissionMode` setter writes CLI configuration. Cherry excludes that setter
  from session controls and retains the native legacy Plan selector.
  Antigravity, Grok Build, and Oh My Pi expose launch-time bypass through the same menu.
  Cline uses its launch flag as a fallback when its native approval control is
  unavailable. A session that requires launch bypass restarts its process with
  the Agent's selected permission and restores the native conversation. Entering
  Plan removes the flag before restoring. Cherry leaves the CLI configuration
  files intact. Explicit custom arguments keep their own policy.
- ACP thoughts become reasoning parts and plan updates replace the current turn's plan.
  Native message IDs provide attribution and do not replace Cherry message UUIDs.
  ACP suppresses transcript replay during load because Cherry already stores it.
  Pi startup banners reported as metadata are filtered only when the same startup
  text is echoed as assistant output.
- Tool details can include diffs, file links and terminal snapshots. Positive line
  numbers open read-only previews at the reported line. Snapshots remain readable
  after the process exits. Completed writes can appear under **File changes** and
  explicit artifacts under **Outputs**.
- Local Agents (ACP, Codex, Cursor, and Claude Code) deliver local file
  attachments as an `Attached files` absolute-path list in prompt text so the
  CLI can read them directly with its own tools. ACP, Codex, Cursor, and
  Claude Code also send native `image` blocks (and native `audio` blocks on
  ACP when advertised) alongside the file path when the runtime supports them;
  unsupported modalities or unreadable raster images degrade to their local
  file path instead of blocking the composer or failing the turn. Missing
  files and unsupported inline-only media without a local file path still fail
  before prompting. The CLI still governs native file access.

### Failure, cancellation and usage

Stop requests protocol cancellation before closing the owned process tree if
necessary. Outstanding approvals settle as denied or cancelled. Partial output
survives failures. Cherry does not replay the prompt or replace a failed native
session with a new one. Non-resumable connections skip idle reclamation for
interactive and reusable task sessions. One-off task sessions use the standard
idle timeout. Closing a non-resumable connection can make it unrestorable.

ACP request cancellation is independent of turn cancellation. A cancelled
approval cannot authorize a later write or process start. Cancelling a terminal
wait leaves the terminal running. Interactive ACP turns expose output/request
limits and refusal as stream finish reasons. Scheduled runs fail on those stop
reasons and retain any partial reply.

ACP per-turn usage comes from the prompt result. The Grok Build adapter also
reads the prompt's `_meta.usage`. When both response fields omit usage, it accepts
a live completion only for the same native session and prompt ID. Background
completions and replayed notifications cannot contribute to the foreground turn.
Session usage updates report context occupancy and cumulative cost. For a normal Pi
reply, the bundled bridge reports the last model request’s input tokens and model
window. Tool-loop billing still sums all successful calls. Inspecting the meter
queries the live Pi session for current occupancy. Compaction or missing request
evidence falls back to Pi’s native reading at settlement. Codex measures
per-turn usage from thread totals relative to a pre-turn baseline so repeated
notifications do not add usage again. Missing usage or cost is left unknown.
Cursor uses the last completed model call for context occupancy and the SDK
run totals for billing. A context reading may contain only the token count.
The window comes from the native runtime or an exactly bound Cherry model
in the provider catalog.
See [AI Usage Records](./ai-usage-records.md#local-agent-observations) for storage,
display and gateway attribution.

## Structured questions

ACP `elicitation/create` form mode uses the AskUserQuestion composer, and active
interactive sessions also support URL mode (`elicitation.url`) by asking the user
to approve before opening the `http`/`https` link in the system browser. Both
modes require the active connection and turn; headless/scheduled runs do not
advertise URL elicitation, and requests outside a conversation return `cancel`.
Flat fields keep native IDs and types. Users can review defaults and explicitly
submit, decline or cancel. `notifications/elicitation/complete`, turn cancellation,
and shutdown release pending questions and URL prompts.

Grok Build uses two native reverse requests. For `ask_user_question`, Cherry
returns the selected labels as an array for each answered question. A free-text
answer uses Grok’s `Other` choice and carries the text in the question’s notes.
The answer belongs to the open request. Submitting an expired card cannot start
another turn.

In a plan interview, **Discuss first** and **Skip interview and plan** are
available from the first question, including before any answer. Both respond to
the pending request with the selected action and the answers filled in so far.
Grok receives the selected labels for each answered question. A free-text-only
answer appears as `Other`; the draft text stays in the composer. Selecting the
last option leaves the interview open for the user’s decision.

For `exit_plan_mode`, approving the displayed plan returns `approved`. Denying
with written feedback returns `cancelled` with the feedback so Grok can revise
the plan. Denying without feedback or running unattended returns `abandoned`.

See [Adding a Runtime](./adding-a-runtime.md) and
[Agent Session Runtime](./agent-session-runtime.md) for the host contract.
