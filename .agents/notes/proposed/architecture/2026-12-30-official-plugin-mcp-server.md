# Agent Note: Standard MCP servers for official plugins

Status: proposed

English | [中文](2026-12-30-official-plugin-mcp-server.zh.md)

## Problem

Agent A has GitHub's review server mounted. A wants to read PR 42, follow a review Skill, fetch a diff, render a review prompt, start a long check and receive an event when the build finishes. Agent B shares the checkout but has no mount. Today the plugin can implement the first step only. The missing operations already have MCP contracts. Each plugin-specific bridge would need to track those contracts and their failure modes.

## Current behavior and evidence

The [Server SDK](../../../../packages/plugin-sdk/src/server/index.ts) requires `PluginMcpTool`, `PluginMcpCall` and `PluginMcpServer`. The [adapter](../../../../src/main/ai/mcp/hostedMcp.ts) constructs a second server that advertises tools only, projects three tool fields and copies text results. Even a server that implements Events or Skills would lose those capabilities here. The mandatory workspace path serves [GitHub](../../../../plugins/github/src/server/reviewMcp.ts). Catalog reads and background subscriptions have no such requirement.

The [in-process connection](../../../../src/main/ai/mcp/connections/InProcessMcpConnection.ts) already accepts an SDK `McpServer` or `Server`. The [client](../../../../src/main/ai/mcp/connections/ClientMcpConnection.ts) already handles all six capabilities. The [Agent bridge](../../../../src/main/ai/mcp/createMcpBridgeServer.ts) skips task coordination, resources and prompts on a hosted mount. Opening the transport alone would also leave background delivery and access by server ID unscoped.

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

Keep the [Hosted MCP decision](../../implemented/architecture/2026-12-29-official-plugin-hosted-mcp.md) for registration, selection, inheritance, approval and revocation. This proposal replaces the tools-only adapter and lifts the deferral of Events, Skills, Tasks, Resources and Prompts. The plugin defines its MCP behavior with the upstream SDK. Cherry owns identity, dispatch policy, transport and shutdown. The existing [Events service](../../../../src/main/ai/mcp/events/McpEventSubscriptionService.ts) owns delivery. The [Skills tools](../../../../src/main/ai/mcp/servers/skills.ts) own discovery and validated reads. The [task service](../../../../src/main/ai/mcp/tasks/McpTaskService.ts) owns jobs and continuations. The Agent bridge consumes resource and prompt catalogs. Page RPC, GenUI and plugin lifecycle events are independent.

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

On disconnect, recover eligible subscriptions from the stored cursor using normal backoff and gap reporting. An unmount stops delivery and invalidates the grant. A new mount cannot revive it. On upgrade, drain finite requests under the [online update rules](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md). Stop long-lived streams before switching. Negotiate again, revalidate the descriptor, arguments, owner and approval, then resume only unchanged authorized subscriptions. Pause on incompatible changes. A failed close must leave dispatch disabled and cleanup retryable. Cancel generation-bound tasks on revocation and suppress stale completions. A job from a retired generation cannot attach to a replacement with the same remote ID.

## Falsifiable assumptions and revisit conditions

A fixture with two parallel sessions must resolve both working directories correctly over a single connection. If the SDK boundary loses request scope, block release until the transport preserves it. If a stream prevents an idle update or an event-only server disappears when tools are absent, the connection lifecycle still depends on tool execution.

## Alternatives considered

Adding `listEvents`, `listSkills` and resource callbacks to the local interface would reproduce the same drift at every protocol revision. A separate stdio service would duplicate activation and credential handling. A manifest catalog would go stale when a server changes its capabilities.

## Proposal

Keep `ctx.registerMcpServer(key, factory)`. Main and the plugin server SDK use `McpServerFactory` directly from `@modelcontextprotocol/server`. The SDK’s import list and the host linker own the executable modules. [The protocol package](../../../../packages/protocol/README.md) contains public data only. It derives wire fields from type-only imports of `@modelcontextprotocol/core` and its extension schemas. The upstream SDK owns all six wire schemas. The factory returns a fresh standard `McpServer` or `Server` accepted directly by the in-process transport. Use the same upstream SDK identity as the host for the server and its official `ext/events`, `ext/skills` and `ext/tasks` entry points. Verify these imports in the packaged linker. Remove the three parallel SDK interfaces and the proxy server. Keep registration, activation accounting and request checks on the host side of the transport. Preserve standard result variants and structured content subject to normal host validation and limits.

Cherry owns the business types in `@cherrystudio/protocol/domain/mcp`. Main, Renderer and the plugin SDK use one public server identity, session owner, origin, instructions, log entry, progress event, tool, prompt, resource and template, Skill entry, event catalog and subscription summary, and task summary and detail. Compose them from upstream descriptors and Cherry fields such as the stable server ID, Agent and session ownership, delivery status and local job ID. The SDK exposes these types to plugins. Host schemas validate these same values at runtime. Configuration secrets, local file references, grants and live connections stay private. A type gives no access to a server or a job.

- **Tools.** The host checks the exact requested tool, arguments, switches and approval immediately before invoking its handler. GitHub requests MCP roots only inside its review handler. The host derives the effective worktree from the bound session, including its environment. Reject missing, ambiguous or stale roots. No workspace field is required to define a server or a tool.
- **Events.** Register the standard `EventsExtension`. Use [ordinary MCP Events](../../implemented/feature/2026-12-16-mcp-events-agent-native.md) for discovery, explicit external watch approval, stream or poll, deduplication, cancellation and wakeups. Discovery and subscriptions are scoped to the mounted owner. A wakeup never authorizes a follow-up tool call.
- **Skills.** Register the standard `SkillsExtension` with Resources. Follow [MCP Skills](../../implemented/feature/2026-10-21-mcp-skills-client.md) for pagination, direct lookup, origin, manifest validation, file limits and attachment containment. Fetch files on demand. With no Resources capability, omit Skills. Deny reads after revocation, including previously known URIs.
- **Tasks.** Use `TasksExtension` and [ordinary MCP Tasks](../../implemented/feature/2026-12-16-mcp-tasks-agent-native.md) for short waits, detachment, progress, input, validation, cancellation and wakeups. Never replay an approved tool invocation to recover a handle.
- **Resources.** Expose lists, templates, reads and supported change notifications through the existing bridge. Admit published URIs and template matches. A validated Skill file may be unlisted. A direct read cannot bypass that file policy or invoke an MCP App.
- **Prompts.** List and get advertised prompts with their arguments and messages on the same mount. Prompt content is untrusted. Neither rendering nor catalog refresh executes a tool.

## Compatibility and migration

Change the SDK, host linker, runtime, GitHub review server and fixtures together before the first release. Preserve the component key, stable ID, Agent selections and tool preferences. Keep the [single registration rule](../../implemented/simplification/2026-12-29-plugin-contribution-declarations.md). Add no second factory, manifest declarations, new permission store or compatibility branch. MCP Apps and arbitrary resource access stay out of scope.

## Acceptance criteria

- AC1 — A packaged official plugin uses the upstream server and three extensions with one registration. The shared protocol entry erases at runtime. Its live capabilities are discoverable without a manifest change, another process or a listening port. (verification: packaged artifact)
- AC2 — GitHub reads PR 42 from the right worktree in two concurrent sessions. A workspace-independent tool and discovery work without a checkout. A stale approval cannot invoke either handler. (verification: unit)
- AC3 — A mounted Agent can discover and approve an event-only server, receive one wakeup for a repeated occurrence, and resume after a gap with truncation visible. Unapproved watches deliver nothing. (verification: unit)
- AC4 — A Skills-only server with Resources supports paginated discovery, direct lookup and a listed attachment. Missing capabilities, an escaping URI, an invalid manifest and oversized content return no file. (verification: unit)
- AC5 — Pi and Claude delegated calls follow ordinary mount policy. An unmounted Agent sharing the same folder cannot discover or use the server. Removing one mount blocks its pending calls, reads and deliveries without affecting another Agent. (verification: Electron)
- AC6 — Disabling, replacing and uninstalling the plugin closes old connections and streams. A new generation exposes only its own capabilities, preserves choices and pauses an incompatible subscription. Failed cleanup can be retried. (verification: packaged artifact)
- AC7 — A valid structured tool result survives end to end. Forged caller metadata and read-only annotations cannot bypass normal host policy. (verification: unit)
- AC8 — A task-capable tool can complete immediately or detach. Only its owner can follow progress, answer input, obtain validated output or cancel it. A revoked or replaced mount delivers no late result. (verification: unit)
- AC9 — A mounted client lists resources, templates and prompts, reads static and templated content, observes supported changes and renders a prompt with arguments. Unknown targets, revoked mounts and unscoped callers get no content. (verification: unit)
- AC10 — The SDK and host consume the same Cherry MCP business types. The host validators and public types agree in both directions. Plugin code can use these types without importing desktop internals or receiving connection secrets. The shared package has no server factory, executable module map or runtime imports. (verification: unit)

## Risks

A second copy of the upstream server SDK can break instance checks in the packaged transport. Test the signed artifact. Background subscriptions can keep old activations alive. Exercise replacement with a live stream, a pending tool approval, a detached task and an in-flight Skill read. A shared resource cache must never return another session’s content.
