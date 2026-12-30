---
description: Unified aiSdk ToolEntry registry — built-in web/kb tools, MCP sync, meta-tools, and deferred exposition
sources:
  - src/main/services/plugins/builtin
  - src/main/services/plugins/builtinAgentPlugins.ts
  - src/main/ai/tools/adapters/aiSdk
  - src/main/ai/tools/adapters/claudeCode/agentTools.ts
  - src/main/ai/mcp/McpCatalogService.ts
  - src/main/ai/mcp/createMcpBridgeServer.ts
---

# Tool Registry

English | [中文](tool-registry.zh.md)

## Model

```ts
interface ToolEntry {
  name: string         // wire-name, what the LLM emits in tool_calls
  namespace: string    // ownership key (web, kb, mcp:<serverId>, meta) — never shown to the model
  namespaceLabel?: string // what `tool_search` groups by and shows; defaults to `namespace`
  description: string  // one-line summary for `tool_search`
  defer: 'never' | 'always' | 'auto'
  tool: Tool           // AI SDK Tool (schema + execute + needsApproval + toModelOutput)
  applies?(scope): boolean
}
```

`registry` (`src/main/ai/tools/adapters/aiSdk/registry.ts`) is a
process-wide singleton. `AiService.onInit()` calls the single
`registerBuiltinTools()` entry point; request preparation later reads the
registry through `buildAgentParams`. Agent-session runtimes build their own
runtime-native tool surfaces. For example,
`tools/adapters/claudeCode/agentTools.ts` combines Claude descriptors with MCP
tools and does not consume this AI SDK `ToolRegistry`.

Tests construct their own `new ToolRegistry()` to avoid singleton pollution.

## Wire-name convention

Double underscore is the segment separator (so internal single `_` stays
unambiguous):

| Source | Name pattern | Example |
|---|---|---|
| Built-in | fixed wire name (`<namespace>_<verb>`) | `web_search`, `kb_search` |
| MCP (AI SDK) | `mcp__<server-slug>__<tool-slug>_<identity-digest>` | `mcp__gmail__sendMessage_a1b2c3d4e5f60718293a` |
| Meta | `tool_<verb>` | `tool_search`, `tool_invoke`, `tool_inspect` (`tool_exec` is defined but not injected — see below) |

The built-in wire names live in `@shared/ai/builtinTools` (single-underscore,
e.g. `web_search`); they are not derived from a `__` segment convention like MCP.
The AI SDK MCP digest is derived from the stable server id plus the original
protocol tool name. The readable slugs romanize Han characters (`tiny-pinyin`)
so CJK names still produce a meaningful segment; kana and Hangul do not
romanize and fall back to `server` / `tool` plus the digest. Claude Code keeps
its separate runtime naming contract.

## Built-in tools

The [Agent settings catalog](../../../../src/shared/ai/builtinPluginTools.ts) contains user choices.
The [AI SDK adapter](../../../../src/main/ai/tools/adapters/aiSdk/builtin/builtinPluginTools.ts)
selects chat tools from the request's capabilities.

| Namespace | Tools | Current gate |
|---|---|---|
| `web` | `web_search`, `web_fetch` | Selected client-side web routes |
| `kb` | `kb_list`, `kb_search`, `kb_read`, `kb_manage` | At least one in-scope knowledge base |
| `file` | `read_file` | First-party conversation attachments exist |
| `fs` | `fs_read` | Persisted/offloaded tool output can be read back |
| `automation` | `automation_repl`, `automation_repl_reset` | The request enables the built-in browser or Computer Use |
| `mcp_resource` | `mcp_resource_list`, `mcp_resource_read` | An in-scope MCP resource server exists |
| `image` | `generate_image` | Assistant opt-in plus a configured painting model |
| `ui` | `render_ui` | The Inline UI switch is on in a conversation; never deferred |

At startup, `registerBuiltinTools` loads the factories declared by built-in
plugins. Browser and
Computer Use share one pair of entries. The host registers attachment reads,
output paging and MCP resources directly. Each entry's `applies` predicate
checks request scope when the request selects tools. Disabling a plugin
therefore does not require rebuilding the process registry. A built-in tool
that requires approval stays visible for review instead of being deferred.
Before execution, the adapter checks for disabled components and newly
required approvals so an earlier selection cannot bypass a settings change.

## MCP tools

`src/main/ai/tools/adapters/aiSdk/mcp/`:

- `resolveAssistantMcpToolIds` — assistant's enabled MCP servers + per-tool
  disable list → set of tool ids.
- `mcpTools.syncMcpToolsToRegistry({ selectedToolIds })` — scans active servers'
  cache-only catalogs via `McpCatalogService.listTools`, matches full tool ids,
  and registers only exact selections as `ToolEntry` objects whose
  `tool.execute` proxies through the MCP transport. The scan stops early once
  every selected id has been claimed. Ownership uses the stable
  `namespace: mcp:<serverId>`; display names never determine it, and
  `namespaceLabel: mcp:<serverName>` is what `tool_search` groups by and shows
  the model. The Assistant registry skips [official plugin servers](../plugin/README.md#mount-a-plugins-mcp-tools).
  Only explicit Agent selections create bridges for those servers.

The sync is idempotent; a stale entry is overwritten on the next sync.

Assistant and Agent tool catalogs apply MCP Apps visibility to model-facing
discovery. The MCP runtime checks that same visibility on the originating
connection before execution, including calls through deferred tools. The
source catalog retains App-only entries for settings and App access.

Successful Assistant MCP tool results can carry a host-issued App reference.
When the saved result enters view, the desktop host rechecks the topic's MCP
selection and the server's tool declaration. The App renders inline after any
declared external origins have been confirmed.
Oversized results keep an App marker in the renderer projection. The host
restores offloaded results before launching the App. If the topic or Assistant
loses access to the source, the host releases both pending and mounted Apps.

### Tool catalog reads never block on MCP

`McpCatalogService` splits the MCP tool catalog into a **read** facade and a
**write/refresh** path:

- **`listTools(serverId)`** is cache-only — it returns the shared
  `mcp.tools.<serverId>` cache and **never connects** to the upstream MCP server.
  Every hot path that builds an agent/chat's tool surface uses it: the Claude Code
  SDK bridge (`createMcpBridgeServer`), `buildMcpToolMetadata`, the agent
  tool-policy (`agentTools.listMcpDescriptors`), and the two AI-SDK adapters
  above. A dead or slow server therefore cannot block agent/chat startup
  (issue #16242).
- **`refreshTools(serverId)`** (and the private `listToolsForServer`) is the live
  path that connects, lists, and writes the cache. It is driven entirely by
  background warmers: `prewarmActiveServerTools` (at `onReady`), the
  `onToolListChanged` refresh, the renderer's on-demand `refreshTools` (via
  `useAgentTools`), the server-enable toggle, and `restartServer`.

`listTools` also fires a single non-blocking `refreshTools` the first time it sees
a never-warmed server (cache `undefined`, distinct from a warmed-but-empty `[]`),
so headless/cron starts self-warm without re-probing dead servers.

Hosted servers skip startup prewarming. A cold list can be empty while discovery
runs. The bridge sends `tools/list_changed` when the cache changes so clients
can list again. On plugin replacement the host invalidates the old list and
connection. If discovery fails, the list stays empty until a successful retry.
The Agent does not need to select the server again.

## Meta-tools

`src/main/ai/tools/adapters/aiSdk/meta/` defines four tools that turn the
registry into a search-then-call interface for the model. Only the first
three are injected:

| Tool | Injected? | Use |
|---|---|---|
| `tool_search` | yes | Browse the deferred pool by namespace + query, returns brief descriptions |
| `tool_inspect` | yes | Emit a JSDoc stub for one tool — enough to call it correctly |
| `tool_invoke` | yes | Invoke any registry tool by name with a JSON arg blob |
| `tool_exec` | **no** | Sandboxed JS exec with the full registry as a global API (`meta/exec/runtime.ts`, `meta/exec/worker.ts`) — defined but intentionally not injected |

The injected three are added to the tool set by `applyDeferExposition` when
(and only when) the request actually defers tools. See below.

## Defer exposition

`src/main/ai/tools/adapters/aiSdk/exposition/`:

- `shouldDefer(entries, contextWindow)` — returns the set of names to
  defer. Two gates above the simple threshold:
  - **MIN_AUTO_DEFER_COUNT** — the auto pool must be large enough that
    search-then-invoke beats inlining.
  - **META_TOOLS_OVERHEAD_TOKENS** — estimated savings must exceed the
    meta-tools' static prompt cost. Without these gates, small tool sets
    and small-context models trigger defer and pay net-negative tokens.

- `applyDeferExposition(tools, registry, contextWindow)` — strips the
  deferred names out of `tools`, injects `tool_search` / `tool_inspect` /
  `tool_invoke`, and returns the entries the system-prompt's
  `<DEFERRED_TOOLS>` section needs to enumerate (so the model knows what
  namespaces exist).

**Approval-gated tools are never deferred.** The shared MCP decision drives
both `defer` and `needsApproval`. A tool that needs consent stays inline.
Deferring it would drop it from the SDK tool-set, so the
gate would never fire and it would be reachable only through `tool_invoke` with no
approval card. As a runtime backstop the `tool_invoke` / `tool_exec` meta-tools also
call `isApprovalGated` at execution time and refuse a gated tool (covering the
`registry.getByName(any-name)` vector), steering the model to call it inline. See
[Tool Approval](./tool-approval.md).

`tool_exec` is **not injected** by `applyDeferExposition` — there is no
`metaTools.exec` flag. The injection site (`applyDeferExposition.ts:50-53`)
deliberately leaves it out: its `worker_threads` + `new Function` sandbox
runs model-authored code with full Node privileges, a privilege-escalation
surface vs the renderer's prior restrictions. It is meant to be re-enabled
behind an explicit Preference key once there is a concrete need.

This statement is specific to the AI SDK registry. The Pi agent runtime has a
native Pi 1.0 `codemode`, `tool_search`, and MCP extensions over its session tools;
see [Pi code mode](./agent-session-runtime.md#pi-code-mode).

## `applies` and tool-call repair

- `applies(scope: ToolApplyScope)` — per-entry predicate consulted at
  `registry.selectActive`. Throws are caught and treated as "inactive"
  with a warning log.
- `createAiRepair(...)` (`tools/adapters/aiSdk/repair.ts`) — passed to AI SDK as
  `experimental_repairToolCall`. When the model emits **malformed args**
  (`InvalidToolInputError`), repair first tries to normalize the input locally.
  A follow-up generation uses the same model and validates the result against
  the tool's input schema. An invalid result from a normally completed
  generation allows one additional attempt unless the Chat request sets
  `maxRetries: 0`. MCP protocol-name aliases are resolved only within the
  full request catalog, including deferred tools. A unique direct match must
  also be inline. Unknown, ambiguous, and deferred direct calls receive distinct
  diagnostics with a recovery hint; no server is selected by guesswork.
- `createMcpAliasMiddleware(...)` canonicalizes streaming start and final call
  names before the SDK creates UI parts, approval records, or saved history.
  It also records the resolved wire name in `tool_invoke` input, so later turns
  use the same MCP formatter and App launch identity after request caches expire.
  Source authorization and App declaration checks still run at launch.
- This alias path belongs to the AI SDK chat runtime. Native Agent runtimes use
  their own tool surfaces and are not covered by this repair.

## Where to read more

- Code: `src/main/ai/tools/adapters/aiSdk/` (Claude Code adapter:
  `src/main/ai/tools/adapters/claudeCode/`)
- Tests: `tools/adapters/aiSdk/__tests__/`,
  `tools/adapters/aiSdk/builtin/__tests__/`,
  `tools/adapters/aiSdk/exposition/__tests__/`,
  `tools/adapters/aiSdk/mcp/__tests__/`,
  `tools/adapters/aiSdk/meta/__tests__/`
- Defer rationale, gate thresholds:
  `tools/adapters/aiSdk/exposition/shouldDefer.ts` (header doc + tests)
- Approval flow: [Tool Approval](./tool-approval.md)
