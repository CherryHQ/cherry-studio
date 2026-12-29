# Agent Note: Mount an official plugin's MCP tools per Agent

Status: proposed

English | [中文](2026-12-29-official-plugin-hosted-mcp.zh.md)

## Problem

A user installs GitHub, adds its review server to Agent A and asks for PR 42 in the current workspace. Agent B uses the same workspace. Only A should see the tool. If the user removes the server while a call awaits approval, answering the old prompt must leave GitHub untouched. The GitHub page should keep working throughout.

## Current behavior and evidence

At `9ed8408bdebe`, the [official manifest tests](../../../../src/main/features/plugins/__tests__/officialManifest.test.ts) reject `contributes.mcpServers`. The [community preview](../../../../src/main/features/plugins/package/community.ts) reads those keys without running code. Neither path registers a server. [Official metadata](../../../../src/main/features/plugins/PluginManagerService.ts) starts with an empty server list.

The [Server SDK](../../../../packages/plugin-sdk/src/server/index.ts) registers RPC routers, providers and surfaces directly on `ctx`. A consumer can retain a raw provider, so the [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) requires restart when it cannot track all uses. The [UI SDK](../../../../packages/plugin-sdk/src/ui/index.ts) scopes `ctx.contribute()` to a window. A review tool must work with the page closed.

The [Agent bridge assembly](../../../../src/main/ai/runtime/agentMcpServers.ts) already reads `agent.mcps`. The [transport resolver](../../../../src/main/ai/mcp/mcpTransportKind.ts) recognizes only known built-ins for in-process execution. The missing link is a revocable lookup from a selected server to a live plugin factory.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Hosted server | Within one installation, `(pluginId, componentKey)` maps to a stable `serverId`. GitHub owns the local key `review`. Display names can change. |
| Registration | One activation generation owns the factory for that key. The factory and its connections live in memory. |
| Mount | The user's selection of `serverId` in one Agent's MCP settings. Server and tool preferences survive temporary unavailability. |
| Call | A request for an original tool name and input on that mount, bound to the live generation, Agent, session, workspace and account scope. |

## Ownership and boundaries

The plugin owns tool definitions and business operations. The [plugin registry](../../../../src/main/services/plugins/PluginRegistryService.ts) owns private preparation, publication and disposal. The [installation manager](../../../../src/main/features/plugins/PluginManagerService.ts) follows the [plugin ownership rules](../../implemented/architecture/2026-12-16-plugin-ownership-and-lifecycle.md) when reconciling component identities with the [MCP data service](../../../../src/main/data/services/McpServerService.ts).

The [MCP runtime](../../../../src/main/ai/mcp/McpRuntimeService.ts) manages connections. The [catalog](../../../../src/main/ai/mcp/McpCatalogService.ts) discovers tools through `tools/list` on the current connection and applies [tool preferences](../../../../src/main/data/services/McpToolService.ts). [AgentService](../../../../src/main/data/services/AgentService.ts) persists the servers the user selects for each Agent. Main applies the existing [tool approval policy](../../../../docs/dev/references/ai/tool-approval.md#mcp-approval-contract) at dispatch.

## Invariants

1. Registration makes a server discoverable in settings. Only an explicit mount allows an Agent's main session to invoke its tools. Child agents have no grant, even when the runtime passes them tool names. A shared workspace, open page or cached tool list grants no access.
2. Resolve the verified installation and live generation by ID. Never fall back to a same-named built-in, a command or a URL. A plugin cannot choose another plugin's identity or the calling session.
3. Check the mount, server and tool switches, current policy and call scope after any approval wait and immediately before execution. A stale approval cannot transfer to a fresh registration. Existing host operations still require their own grants.

## Lifecycle, failure, and recovery

```mermaid
sequenceDiagram
    participant P as Plugin Server
    participant H as Plugin host
    participant M as Main and MCP bridge
    participant A as Agent A
    participant U as User
    P->>H: ctx.registerMcpServer('review', factory)
    H->>H: Commit verified activation and publish server ID
    U->>M: Mount review for Agent A
    M->>H: Resolve the live factory for this server ID
    H->>P: Open an in-process connection on demand
    M->>P: Discover tools on the current connection (tools/list)
    P-->>M: Return tool definitions
    M-->>A: Expose enabled tools for this mount
    Note over M,A: Deny subagent calls even if Claude exposes the tool name
    A->>M: Request PR 42 through the bridge
    opt Policy requires approval
        M->>U: Request approval for this call
        U-->>M: Answer after a possible change of mount
    end
    alt Allowed and mount, generation and scope still valid
        M->>H: Resolve current endpoint
        H->>P: Read PR 42 in the bound workspace
        P-->>M: Return scoped result
        M-->>A: Deliver if still current
    else Denied or stale
        M-->>A: Reject without dispatch
    end
```

Prepare registrations privately during `setup(ctx)`. Duplicate keys fail preparation. Reuse the [component mapping](../../../../src/main/features/plugins/projection/mcpProjector.ts) in `plugin_component`. Commit it with the installation before publication. Keep plugin code and connection I/O outside the transaction. A failed candidate publishes nothing. After a crash, recover the committed release and rebind its factories before accepting calls. A stored row alone cannot open a connection.

On unmount, invalidate that Agent's pending calls without interrupting other mounts. On disable, revocation or disposal, stop new calls first, cancel outstanding work, close connections and discard stale results. Retry failed cleanup with dispatch closed. Re-enabling preserves selections. A committed removal of a key or uninstall removes its mounts. Reinstalling the same ID requires a fresh selection.

Follow the [online update rules](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md). Count MCP calls as work owned by the activation. Pause new calls and recheck for active work before switching. If busy, defer the switch and resume the eligible version. Otherwise close idle connections before replacement. When the same key survives, keep its ID and preferences, invalidate old tool lists and refresh the [bridge](../../../../src/main/ai/mcp/createMcpBridgeServer.ts). Rebuild stale tool bindings before the next turn if the client cannot refresh them. Never replay a call across versions.

## Falsifiable assumptions and revisit conditions

If a retained endpoint can still run after disposal, require restart for that release until its lifetime is trackable. If an adapter cannot identify the calling Agent or isolate two simultaneous workspaces, withhold hosted tools on that adapter until it can.

## Alternatives considered

The [earlier distribution design](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md#mcp-contributions) proposed a manifest-generated provider. It duplicates the runtime registration and a raw provider can prevent live updates. A separate `mcp.provide` grant would ask the user to decide at installation before choosing an Agent. Mounting and tool approval already cover those choices.

The [built-in tool catalog](../../implemented/architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md) lets Agent settings show bundled tools synchronously. Copying hosted tools into that catalog would tie tool changes to desktop releases. Settings only need a registered server to offer a mount. Its tools can be discovered on demand.

## Proposal

Add `ctx.registerMcpServer(key, factory)` alongside `registerRpcRouter`, `registerProvider` and `registerSurfaces`. Keep a single Server entry point with no UI alias or separate MCP namespace. The [GitHub entry](../../../../plugins/github/src/server/official.ts) registers `review` once during `setup(ctx)` using the adapter it shares with the review page.

```ts
ctx.registerMcpServer('review', () => createReviewServer(adapter))
```

The host supplies `pluginId` from the verified activation. The key identifies the server even when its tools change. The method returns a disposable owned by that activation. Main resolves the live factory and creates one instance per connection on demand using the [in-process transport](../../../../src/main/ai/mcp/connections/InProcessMcpConnection.ts). Only the host supplies the call scope and cancellation signal. Never keep a mutable current session on the shared adapter. No extra process, listening port or UI Worker is needed.

Define each tool once on the server. Keep hosted server keys and tool lists out of the official manifest and the built-in tool catalog. If `tools/list` fails, preserve the mount and retry discovery against the current registration. Never serve tools cached from a previous activation.

Start with MCP Tools. GitHub's read-only `get_pull_request` accepts only a PR number. Resolve the repository and Git host from the session workspace and verify the account through the [GitHub adapter](../../../../plugins/github/src/server/githubAdapter.ts). Return the PR number, title and state. Reject an ambiguous repository or a changed account. Keep page RPC independent. Resources, Prompts, Apps, Tasks and Events remain deferred for official packages.

## Compatibility and migration

Keep the [v1 installation contract](../../implemented/simplification/2026-12-28-official-plugin-contract-v1.md). Add no manifest field, `hostAccess` value or new permission store. Continue rejecting official `contributes.mcpServers` and unknown permissions. Existing built-ins, imported `mcp.json` servers and community preview retain their current behavior.

The [first-release registration contract](../simplification/2026-12-29-plugin-contribution-declarations.md) requires the Server context to provide `ctx.registerMcpServer`. Plugins choose whether to use it. GitHub calls it unconditionally. A registration error fails preparation of the whole candidate. There is no released host to support with a feature check, alternate entry or version bump. Adding tools within this contract only requires a plugin release. Never infer a mount from installation.

## Acceptance criteria

- AC1 — The SDK requires `ctx.registerMcpServer`. Enabling GitHub without a manifest MCP declaration lists one review server before any page opens. No Agent sees its tools until mounted. A failed `ctx.registerMcpServer` call leaves neither the candidate's server nor its page visible. Official `contributes.mcpServers` still fails validation. (verification: SDK types, package and PluginManagerService tests)
- AC2 — Mounting review on A exposes `get_pull_request` once. A reads PR 42 with the page closed. B and Pi subagents cannot discover or invoke it. Native Claude Code subagents may inherit the tool name. Main denies their calls before dispatch, including in automatic mode. (verification: Pi Durable and Claude Code integration)
- AC3 — Denying a manual request, disabling the tool or removing and restoring the mount during approval produces zero tool executions. A fresh allowed request runs once. (verification: MCP approval and dispatch tests)
- AC4 — Two simultaneous workspaces resolve PR 42 in their own repositories. Switching accounts during a read drops the old result. Cancelling one request leaves the other usable. (verification: packaged GitHub fixture)
- AC5 — A duplicate key or interrupted preparation exposes no candidate. Restart restores only committed registrations. Disabling blocks stale handles and fallback to a namesake even on cleanup failure. Re-enabling retains the user's choices and reinstalling inherits no mount. (verification: plugin lifecycle fault injection and MCP transport tests)
- AC6 — An approved update waits for a running read. With the desktop unchanged, the mounted Agent sees a tool added by the new plugin release and loses access to a removed tool and the old endpoint. Disabled-tool choices survive and no operation is replayed. (verification: two signed releases in an isolated Electron trial)
- AC7 — If the first `tools/list` after replacement fails, no stale tools are exposed. Retrying against the new server restores the current list without a second registration or a new mount. (verification: MCP catalog and bridge tests)

## Risks

[Claude Code subagents](https://code.claude.com/docs/en/sub-agents#available-tools) inherit tools from the parent by default. The SDK supports a separate allowlist for custom agents, but cannot hide individual names from every native subagent. Keep the main mount and reject subagent calls in `PreToolUse` and `canUseTool`. Revisit name filtering when the SDK supports per-child tool visibility.

An official Server runs as trusted in-process code. Mount and approval checks govern the host's invocation path. They cannot sandbox native code. A new tool on a mounted server may become visible under existing policy. Review its scope with the package and never infer trusted read-only status from a plugin annotation.
