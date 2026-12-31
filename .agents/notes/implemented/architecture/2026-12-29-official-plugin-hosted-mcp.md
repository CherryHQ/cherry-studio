# Agent Note: Mount an official plugin's MCP tools per Agent

Status: implemented

English | [中文](2026-12-29-official-plugin-hosted-mcp.zh.md)

## Problem

A user installs GitHub, adds its review server to Agent A and asks for PR 42 in the current workspace. Agent B uses the same workspace. Only A and its delegated tasks should see the tool. If the user removes the server while a call awaits approval, answering the old prompt must leave GitHub untouched. The GitHub page should keep working throughout.

## Current behavior and evidence

The [official manifest](../../../../src/main/features/plugins/__tests__/officialManifest.test.ts) rejects `contributes.mcpServers`. The [community preview](../../../../packages/agent-plugin-format/src/community.ts) reports static entries and access requests. It cannot enumerate dynamic registrations. The [Server SDK](../../../../packages/plugin-sdk/src/server/index.ts) lets the verified plugin register a factory during setup. The [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) publishes it after the installation commits.

[Agent bridge assembly](../../../../src/main/ai/runtime/agentMcpServers.ts) resolves selected servers through a [live mount](../../../../src/main/ai/mcp/hostedMount.ts). Ordinary chats and unselected Agents cannot acquire it. A [hosted connection](../../../../src/main/ai/mcp/hostedMcp.ts) can therefore serve two workspaces without relying on an open page or a shared current session.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Hosted server | Within one installation, `(pluginId, componentKey)` maps to a stable `serverId`. GitHub owns the local key `review`. Display names can change. |
| Registration | One activation generation owns the factory for that key. The factory and its connections live in memory. |
| Mount | The user's selection of `serverId` in one Agent's MCP settings. Server and tool preferences survive temporary unavailability. |
| Call | A request for an original tool name and input on that mount, bound to the live generation, Agent, session, workspace and account scope. |

## Ownership and boundaries

The plugin owns tool definitions and business operations. The [plugin registry](../../../../src/main/services/plugins/PluginRegistryService.ts) owns private preparation, publication and disposal. The [installation manager](../../../../src/main/features/plugins/PluginManagerService.ts) follows the [plugin ownership rules](./2026-12-16-plugin-ownership-and-lifecycle.md) when reconciling component identities with the [MCP data service](../../../../src/main/data/services/McpServerService.ts).

The [MCP runtime](../../../../src/main/ai/mcp/McpRuntimeService.ts) manages connections. The [catalog](../../../../src/main/ai/mcp/McpCatalogService.ts) discovers tools through `tools/list` on the current connection and applies [tool preferences](../../../../src/main/data/services/McpToolService.ts). [AgentService](../../../../src/main/data/services/AgentService.ts) persists the servers the user selects for each Agent. Main applies the existing [tool approval policy](../../../../docs/dev/references/ai/tool-approval.md#mcp-approval-contract) at dispatch.

## Invariants

1. Registration makes a server discoverable in settings. Pi and Claude Code subagents inherit their owning Agent's explicit mount by default, following ordinary MCP rules. Tasks with inherited or isolated context share that mount's scope. Other Agents gain no access by sharing a workspace.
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
    Note over M,A: Subagents inherit the mount. Each call needs its own policy check.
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

Follow the [online update rules](./2026-12-29-official-plugin-online-updates.md). Count MCP calls as work owned by the activation. Pause new calls and recheck for active work before switching. If busy, defer the switch and resume the eligible version. Otherwise close idle connections before replacement. When the same key survives, keep its ID and preferences, invalidate old tool lists and refresh the [bridge](../../../../src/main/ai/mcp/createMcpBridgeServer.ts). Rebuild stale tool bindings before the next turn if the client cannot refresh them. Never replay a call across versions.

## Falsifiable assumptions and revisit conditions

If a retained endpoint can still run after disposal, require restart for that release until its lifetime is trackable. If an adapter cannot identify the calling Agent or isolate two simultaneous workspaces, withhold hosted tools on that adapter until it can.

## Alternatives considered

The [earlier distribution design](./2026-12-18-official-plugin-distribution-and-server.md#mcp-contributions) proposed a manifest-generated provider. It duplicates the runtime registration and a raw provider can prevent live updates. A separate `mcp.provide` grant would ask the user to decide at installation before choosing an Agent. Mounting and tool approval already cover those choices.

The [built-in tool catalog](./2026-12-24-agent-builtin-plugin-tool-catalog.md) lets Agent settings show bundled tools synchronously. Copying hosted tools into that catalog would tie tool changes to desktop releases. Settings only need a registered server to offer a mount. Its tools can be discovered on demand.

## Decision

`ctx.registerMcpServer(key, factory)` is the sole Server registration entry point for hosted MCP. The [GitHub entry](../../../../plugins/github/src/server/official.ts) registers `review` once during `setup(ctx)` using the adapter it shares with the review page.

```ts
ctx.registerMcpServer('review', () => createReviewServer(adapter, ctx.version))
```

The host supplies `pluginId` from the verified activation. The key identifies the server even when its tools change. The method returns a disposable owned by that activation. Main resolves the live factory and creates one instance per connection on demand using the [in-process transport](../../../../src/main/ai/mcp/connections/InProcessMcpConnection.ts). Only the host supplies the call scope and cancellation signal. Never keep a mutable current session on the shared adapter. No extra process, listening port or UI Worker is needed.

The server defines each tool once. Keep hosted server keys and tool lists out of the official manifest and the built-in tool catalog. If `tools/list` fails, preserve the mount and retry discovery against the current registration. Never serve tools cached from a previous activation.

GitHub's [read-only tool](../../../../plugins/github/src/server/reviewMcp.ts) `get_pull_request` accepts only a PR number. Request roots inside the handler and resolve the repository and Git host from the session worktree and verify the account through the [GitHub adapter](../../../../plugins/github/src/server/githubAdapter.ts). Return the PR number, title and state. Reject an ambiguous repository or a changed account. Keep page RPC independent. MCP Apps remain outside this integration.

The [standard Server decision](./2026-12-30-official-plugin-mcp-server.md) defines the shared MCP types and negotiation for Tools, Events, Skills, Tasks, Resources and Prompts. This decision continues to own registration, Agent selection, inheritance, approval and revocation.

## Compatibility and migration

The host keeps the [v1 installation contract](../simplification/2026-12-28-official-plugin-contract-v1.md). It adds no manifest field, `hostAccess` value or new permission store. It rejects official `contributes.mcpServers` and unknown permissions. Existing built-ins, imported `mcp.json` servers and community preview retain their current behavior.

The [first-release registration contract](../simplification/2026-12-29-plugin-contribution-declarations.md) requires the Server context to provide `ctx.registerMcpServer`. Plugins choose whether to use it. GitHub calls it unconditionally. A registration error fails preparation of the whole candidate. There is no released host to support with a feature check, alternate entry or version bump. Adding tools within this contract only requires a plugin release. Never infer a mount from installation.

## Consequences

Subagents inherit the owning Agent's mount and tool restrictions. Each call follows current approval policy and cannot reuse another call's grant. Removing the mount invalidates outstanding requests even during approval. Revisit finer controls when custom subagents can express individual tool choices.

An official Server runs as trusted in-process code. Mount and approval checks govern the host's invocation path. They cannot sandbox native code. A new tool on a mounted server may become visible under existing policy. Review its scope with the package and never infer trusted read-only status from a plugin annotation.

## Verification

- AC1 — SDK type checks, `officialManifest.test.ts`, GitHub's `build.test.ts` and `PluginManagerService.test.ts` verified one page-independent registration, rejection of manifest servers and no publication after a failed setup. `resolveAssistantMcpTools.test.ts` checked ordinary chat isolation.
- AC2 — `trial.sh --updates` ran a Pi Agent turn for PR 42 with the review page closed. `durableDesktop.test.ts` checked MCP extension inheritance in both Pi child modes. `PluginManagerService.test.ts` checked an unmounted Agent, independent Pi and Claude child approvals and invalidation on unmount. Claude checks use SDK-shaped hook and permission callback inputs, without a live model.
- AC3 — `PluginManagerService.test.ts` checked execution counts on denial, tool disable, removal and reselection during approval, and a fresh allowed request.
- AC4 — GitHub's packaged `build.test.ts` and the bridge tests in `PluginManagerService.test.ts` exercised concurrent workspaces, changed credentials or repository, and cancellation of one request.
- AC5 — `PluginRegistryService.test.ts`, `PluginManagerService.test.ts` and `mcpTransportKind.test.ts` covered duplicate keys, interrupted preparation, restart, failed close, revoked handles, namesake fallback, re-enable and uninstall.
- AC6 — `trial.sh --updates` held a signed release switch behind an active read. The same Agent then used `read_pull_request` in place of `get_pull_request`. The original tool stayed disabled when it returned, including after restart. The fixture recorded only the two requested reads.
- AC7 — `PluginManagerService.test.ts` injected a failed first discovery after replacement. A retry on the same mount returned only the replacement's tools.
