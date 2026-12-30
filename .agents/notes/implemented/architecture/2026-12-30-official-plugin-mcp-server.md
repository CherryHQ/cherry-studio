# Agent Note: Standard MCP servers for official plugins

Status: implemented

English | [中文](2026-12-30-official-plugin-mcp-server.zh.md)

## Problem

An Agent with a mounted review server may need to read PR 42, follow a Skill, fetch a diff, render a prompt, start a long check or watch a build. A second Agent sharing the checkout has no access until the user mounts the server for it. The former adapter required a workspace on every call and discarded capabilities beyond text tools.

## Current behavior and evidence

The [Server SDK](../../../../packages/plugin-sdk/src/server/index.ts) accepts the upstream factory. The [linker](../../../../src/main/features/plugins/package/official/link.ts) supplies the same server and extension modules as the host. The [in-process connection](../../../../src/main/ai/mcp/connections/InProcessMcpConnection.ts) passes each new instance to the SDK transport. The [endpoint](../../../../src/main/ai/mcp/hostedMcp.ts) tracks live requests and checks dispatch without translating tool definitions or results.

The [Agent bridge](../../../../src/main/ai/mcp/createMcpBridgeServer.ts) exposes the negotiated tools, resources and prompts. On a cold start it uses the existing bounded catalog warm-up. If discovery takes longer, the Agent starts with an empty tool catalog. The host refreshes that catalog when tools arrive. The next connection negotiates the full set of available capabilities. [GitHub](../../../../plugins/github/src/server/reviewMcp.ts) uses the tool path. The [installed package tests](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts) exercise the other capabilities with standard servers.

## Bounded context and domain model

| Concept | Identity and authority |
| --- | --- |
| Registration | A verified plugin activation supplies a factory for one local key. Installation and key determine the stable server ID. |
| Connection | The runtime owns one standard server instance per connection and the capabilities negotiated for that generation. |
| Mount | The user selects a server for an Agent. A removed and re-added mount has a new lifetime. |
| Tool call | One live mount, originating session, approved operation and cancellation signal. Concurrent calls may use different working directories. |
| Subscription | Owner, server, event, validated arguments and approved delivery target. Its cursor can outlive a connection. |
| Skill | Server ID and canonical Skill URI identify the workflow. Its current manifest governs attachment reads. |
| Task | The issuing server generation and remote task ID identify work. The initiating session owns its local job, progress and result. |
| Resource or prompt | A URI or a name and arguments identify a request within one mounted server. Content confers no authority. |

## Ownership and boundaries

Keep the [Hosted MCP decision](./2026-12-29-official-plugin-hosted-mcp.md) for registration, selection, inheritance, approval and revocation. The standard Server replaces the former tools-only adapter. The plugin defines its MCP behavior with the upstream SDK. Cherry owns identity, dispatch policy, transport and shutdown. The existing [Events service](../../../../src/main/ai/mcp/events/McpEventSubscriptionService.ts) owns delivery. The [Skills tools](../../../../src/main/ai/mcp/servers/skills.ts) own discovery and validated reads. The [task service](../../../../src/main/ai/mcp/tasks/McpTaskService.ts) owns jobs and continuations. The Agent bridge consumes resource and prompt catalogs. Page RPC, GenUI and plugin lifecycle events are independent.

## Invariants

1. A registration grants no Agent access. Check the current activation, mount and operation-specific policy before dispatch and before publishing results or delivering an event. Pi and Claude delegated work retains the parent's ordinary MCP inheritance and approval rules.
2. The host supplies scope per request. Tool arguments, event payloads, request metadata and plugin annotations cannot select an Agent or workspace, waive approval or convert an external event into a trusted internal signal.
3. Discovery does not create a subscription, run a Skill, install files or grant general resource access. A server may provide only Events or only Skills. An empty tool list is valid.
4. Ordinary Chat, the gateway and unscoped IPC requests cannot use a hosted server by guessing its ID. Settings may show the server and tool choices.
5. A connection can serve many sessions. Neither an instance field nor a global variable may hold a mutable current session. Revoking one mount leaves other authorized mounts usable.

## Lifecycle, failure, and recovery

```mermaid
sequenceDiagram
    participant P as Plugin activation
    participant H as Plugin registry
    participant M as MCP runtime
    participant A as Agent A
    participant U as User
    P->>H: Register factory privately
    H->>M: Publish server ID after commit
    U->>M: Mount server for A
    M->>P: Create one standard server per connection
    P-->>M: Negotiate Tools, Events, Skills, Tasks, Resources and Prompts
    A->>M: Request operation
    alt Tool
        M->>U: Apply normal tool approval policy
        M->>P: Recheck live call and dispatch
        opt Handler needs a checkout
            P->>M: Request roots for this call
            M-->>P: Return the current session root if still authorized
        end
        opt Task handle
            M->>M: Bind to the initiating session and generation
            M->>M: Check session ownership on reads, input and cancellation
            M->>P: Observe, answer authorized input or cancel
            M-->>A: Deliver validated result only to the owner
        end
    else Event
        M->>U: Confirm external watch
        M->>P: Subscribe with approved arguments
        P-->>M: Occurrence and cursor
        M-->>A: Recheck owner and deliver untrusted payload
    else Skill
        M->>P: Discover or fetch current manifest
        M->>P: Read requested file within manifest
        M-->>A: Return validated content and origin
    else Resource or prompt
        M->>P: List entries and templates on the mounted connection
        M->>P: Read an admitted URI or get the named prompt
        M-->>A: Return content while the mount remains live
    end
    U->>M: Unmount A
    M->>M: Cancel A's requests, tasks and watches and drop late results
    H->>M: Retire activation
    M->>P: Close all remaining streams and connections
```

On disconnect, recover eligible subscriptions from the stored cursor using normal backoff and gap reporting. An unmount stops delivery and invalidates the grant. A new mount cannot revive it. On upgrade, drain finite requests under the [online update rules](./2026-12-29-official-plugin-online-updates.md). Stop long-lived streams before switching. Negotiate again, revalidate the descriptor, arguments, owner and approval, then resume only unchanged authorized subscriptions. Pause on incompatible changes. A failed close must leave dispatch disabled and cleanup retryable. Cancel generation-bound tasks on revocation and suppress stale completions. A job from a retired generation cannot attach to a replacement with the same remote ID.

## Falsifiable assumptions and revisit conditions

A fixture with two parallel sessions must resolve both working directories correctly over a single connection. If the SDK boundary loses request scope, block release until the transport preserves it. If a stream prevents an idle update or an event-only server disappears when tools are absent, the connection lifecycle still depends on tool execution.

## Alternatives considered

Adding `listEvents`, `listSkills` and resource callbacks to the local interface would reproduce the same drift at every protocol revision. A separate stdio service would duplicate activation and credential handling. A manifest catalog would go stale when a server changes its capabilities.

## Decision

Keep `ctx.registerMcpServer(key, factory)`. Main and the plugin server SDK take `McpServerFactory` directly from `@modelcontextprotocol/server`. [The protocol package](../../../../packages/protocol/README.md) contains only public data types derived from MCP core schemas. The upstream SDK owns all six wire schemas. A factory returns a fresh standard `McpServer` or `Server` per connection. The official linker supplies `@modelcontextprotocol/server` and its `ext/events`, `ext/skills` and `ext/tasks` entry points. The host owns registration, activation accounting, validation and request checks. Standard result variants and structured content survive normal host limits.

Cherry owns the business types in [`@cherrystudio/protocol/domain/mcp`](../../../../packages/protocol/src/domain/mcp.ts). Main, Renderer and the plugin SDK use one public server identity, session owner, origin, instructions, log entry, progress event, tool, prompt, resource and template, Skill entry, event catalog and subscription summary, and task summary and detail. Compose them from upstream descriptors and Cherry fields such as the stable server ID, Agent and session ownership, delivery status and local job ID. Main and Renderer import directly from the protocol package. The plugin SDK exports the same types for plugin authors. IPC, DataApi and storage validate their inputs locally. Configuration secrets, local file references, grants and live connections stay private. A type gives no access to a server or a job.

- **Tools.** The host checks the exact requested tool, arguments, switches and approval immediately before invoking its handler. GitHub requests MCP roots only inside its review handler. The host derives the effective worktree from the bound session, including its environment. Reject missing, ambiguous or stale roots. No workspace field is required to define a server or a tool.
- **Events.** Register the standard `EventsExtension`. Use [ordinary MCP Events](../feature/2026-12-16-mcp-events-agent-native.md) for discovery, explicit external watch approval, stream or poll, deduplication, cancellation and wakeups. Discovery and subscriptions are scoped to the mounted owner. A wakeup never authorizes a follow-up tool call.
- **Skills.** Register the standard `SkillsExtension` with Resources. Follow [MCP Skills](../feature/2026-10-21-mcp-skills-client.md) for pagination, direct lookup, origin, manifest validation, file limits and attachment containment. Fetch files on demand. With no Resources capability, omit Skills. Deny reads after revocation, including previously known URIs.
- **Tasks.** Use `TasksExtension` and [ordinary MCP Tasks](../feature/2026-12-16-mcp-tasks-agent-native.md) for short waits, detachment, progress, input, validation, cancellation and wakeups. Task cards and Agent tools identify the owning session. Main checks the job before returning details, accepting input or cancelling. A task asking for roots uses its original live mount. Never replay an approved invocation to recover a handle.
- **Resources.** Expose lists, templates, reads and supported change notifications through the existing bridge. Admit published URIs and template matches. A validated Skill file may be unlisted. A direct read cannot bypass that file policy or invoke an MCP App.
- **Prompts.** List and get advertised prompts with their arguments and messages on the same mount. Prompt content is untrusted. Neither rendering nor catalog refresh executes a tool.

## Compatibility and migration

The SDK, host linker, runtime and GitHub review server use the same contract before the first release. The component key, server ID, Agent selections and tool preferences remain stable. The [single registration rule](../simplification/2026-12-29-plugin-contribution-declarations.md) still applies. No new manifest entry or permission store is needed.

## Consequences

An official server can support a single capability without a placeholder tool. Cherry controls the connection and can revoke one mount independently. A live update waits for finite work. Open streams end with the old connection. A newly installed version can resume a compatible watch from its cursor, but it cannot recover a task from a retired in-memory instance.

A public type grants no execution rights. Official code runs in the host process. The linker restricts imports, and the host checks each operation. This integration excludes MCP Apps and arbitrary resource reads.

## Verification

The [installation and Agent tests](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts) use signed packages, SQLite with production migrations, and MCP clients on linked transports. The desktop trials use a local model and a fixture `gh`.

- AC1 — The installed package registers one `McpServer` with all six capabilities. [Linker tests](../../../../src/main/features/plugins/__tests__/officialLink.test.ts) check the four module identities and forbidden imports. The [protocol boundary](../../../../packages/protocol/tests/boundary/dependencies.test.ts) checks type erasure.
- AC2 — The [GitHub package](../../../../plugins/github/tests/build.test.ts) reads PR 42 concurrently from two repositories and rejects missing or ambiguous roots and account changes. The installed server runs `now` without a checkout. Stale approvals never reach the handler.
- AC3 — The event-only package rejects invalid filters and a stale watch. An approved duplicate occurrence produces one delivery. A compatible update resumes with a visible gap. A changed descriptor pauses the subscription.
- AC4 — The Skills package paginates, loads a manifest and verifies an attachment. The Agent picker inserts the server ID and Skill URI. Switching sessions or reopening the picker discards the old catalog. The direct resource route rejects its custom URI. [Wire](../../../../src/main/ai/mcp/connections/__tests__/McpSkillsWire.test.ts), [tool](../../../../src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts) and [content](../../../../src/main/ai/skills/__tests__/mcpSkillContent.test.ts) tests cover missing capabilities, path escapes, invalid manifests and size limits.
- AC5 — In a packaged Electron trial, Pi and Claude parent and delegated calls each produced zero PR reads on denial, disablement or reselection during approval, and one read after approval. An unselected Agent on the same checkout could not use a copied configuration. Revocation left a second authorized Agent connected.
- AC6 — [The update trial](../../../../scripts/official-plugins/trial.sh) verifies a tool rename, preserved mount and disabled choice after restart. Installation tests cover outstanding opens, stream replacement, uninstall, failed close and cleanup retry.
- AC7 — The mounted clients receive structured results from their own worktrees despite forged metadata. A read-only hint does not skip the approval prompt.
- AC8 — The task package returns an inline result or a detached job. The original session receives progress, verified roots, an input request and a result. Other sessions and unscoped cards cannot read, answer or cancel. A revoked task cannot wake the session.
- AC9 — Legacy and modern clients list, read, subscribe and render prompts. The [Agent composer](../../../../src/renderer/components/composer/tools/definitions/useComposerMcpCatalog.ts) scopes menus to the current session. Main rejects a mismatched Agent even when both Agents select the same server. After a slow handshake the Agent starts with an empty tool catalog and negotiates the upstream capabilities on reconnect. Tests reject unpublished URIs, mismatched content and stale connections. [Gateway tests](../../../../src/main/features/apiGateway/routes/__tests__/mcp.test.ts) exclude hosted servers.
- AC10 — The [SDK consumer](../../../../packages/plugin-sdk/tests/boundary/api.consumer.ts) uses the public business types without Node or desktop imports. The [host contract](../../../../src/shared/ipc/schemas/__tests__/mcp.test.ts) checks the actual IPC and DataApi routes in both directions. A catalog response drops local file references. Adding an environment field or making a prompt ID optional fails the corresponding type check.
