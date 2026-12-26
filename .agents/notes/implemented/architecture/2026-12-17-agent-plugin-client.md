# Agent Note: Agent clients and plugin boundaries

Status: implemented

English | [中文](2026-12-17-agent-plugin-client.zh.md)

## Problem

A GitHub review, a selection in Notes and a translation can all supply context for a turn. Each page decides what to share and how much UI to own. Coupling submission to a mounted chat forces even a single “Summarize selection” button to create a chat view. Direct IPC per page creates competing approval, cancellation and cleanup flows.

## Decision

The [official plugin proposal](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) keeps these client entry points and moves structured page context and revocation checks to the Harness request boundary.

### Choose an integration

Apply the [unified plugin model](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md). All three integrations share the host session and turn runtime. Pages may omit Agent entirely.

| What the page needs | What the page supplies | What the host handles |
|---|---|---|
| `AgentChatSlot`, for example a Notes sidebar | Stable `resourceId`, name, current context and optional existing session | Mount full chat, create a session on demand and notify the page through `onSessionCreated` |
| `AgentConversation`, for example a PR drawer | Selected `sessionId`, context and optional toolbar | Render messages, input and streaming updates for that session |
| `api.agent`, for example a custom translation page | Pick an agent, create or look up a session, submit or cancel work | Validate requests and reuse approval, execution and cancellation flows |

The page mounts `AgentChatSlot` to consume host UI. The host mounts `agentRightPanelSlot` and plugins register content there to extend host UI. Notes and translation are illustrative consumers.

### Separate client contracts from React bindings

Trusted server and renderer plugins receive `ctx.api` in `setup`. Both expose `api.agent` and `api.workspace`. The renderer adds window commands to the owning domains. The host uses `createPluginApi` from `@cherrystudio/plugin-sdk/api` to bind methods for each activation. Disposal revokes captured methods and cancels pending environment provisioning. Accepted turns remain owned by the session. Session, workspace and turn operations need no mounted React tree. Navigation and deletion confirmation require a window. Isolated processes receive no direct client.

The ES-only client lives in `plugin-sdk/src/api`. Each domain declares one operation contract such as `AgentHostContract`. The SDK composes these into `HostApiContract`. A typed tuple path determines the input, result and progress type. The SDK snapshots page context on submission, binds cancellation and isolates progress callback errors. Each domain composes its own window commands, alongside [`api/window`](../../../../packages/plugin-sdk/src/api/window/index.ts) (`window.notify` and `window.openExternalUrl`) validated by the renderer host adapter.

Host assembly providers and low-level bridges (`PluginUiHostProvider`, `PluginScopeProvider`, `useOptionalPluginUiHostBridge`, `usePluginScopeId`, `createPluginRpcClient`, `AgentSessionPluginProvider`, and `AgentSurfaceProvider`) live under `@cherrystudio/plugin-sdk/host` (gated behind the custom `cherry-host` export condition so plugins cannot resolve it). `<PluginScopeProvider>` freezes one capability-scoped `BoundPluginScope` in closure so hooks under `@cherrystudio/plugin-sdk/ui` accept no `explicitPluginId` escape hatch, and legacy bridges (`useHostActions`, `AgentSessionActions.sendAgentPrompt`, `PluginHostBridge`, `PluginSessionHost`) are removed. Cross-plugin event subscriptions and host event emissions use forge-proof `defineEvent()` tokens checked by `PluginRegistryService`.

### Host calls and extension boundaries

- Server plugins call locally with a `headless` interaction context. Trusted renderer code uses `plugin.host.*`. Main derives the interaction window from the sender and verifies the built-in plugin ID and activation generation. A restart revokes old requests. Host pages use a separate binding. Isolated plugins have no entry point.
- Both paths use the same Agent and Workspace handlers in Main. `sessions.create` receives the full `CreateAgentSessionInput`. Main chooses whether to provision an environment, checks session eligibility, projects public fields, translates errors and resolves live stream topics. Submission reports acceptance only. DataApi notifies windows of committed changes.
- An operation changes its domain contract, client and handler. A new domain also requires explicit composition in the SDK and Main. Transports carry calls, cancellation and progress. Adding a transport leaves domain operations unchanged. Plugin RPC continues to use `plugin.rpc.*`.

Clearing data for an enabled built-in deactivates the old instance. After attempting reactivation, Main publishes the latest state and activation generation to all windows. Windows replace clients on `plugin.state_changed`. Cache notifications only clear caches. Captured methods from the old activation remain revoked. If the caller expires during asynchronous validation, stop before entering the domain handler. The session retains ownership of accepted turns.

Server plugins submit headless turns through the main process without a window. The caller receives provisioning progress directly. Disabling the caller cancels its pending operation even when a different plugin supplies the environment.

Scoped renderer plugins read the same instance with `usePluginApi`, `useAgent`, `useWorkspace` and `useWindow` from `@cherrystudio/plugin-sdk/ui`. They return `null` without an active plugin scope.

Client implementations are grouped by domain under `packages/plugin-sdk/src/api/`. The package export map determines public imports.

| Target directory | Operations and boundaries |
|---|---|
| `api/agent` | `agent.list`, `sessions.get`, `sessions.create`, `turns.submit` and `turns.cancel`. Pass identifiers and values, never component references. Renderer plugins can also call `sessions.open` and `sessions.requestDeletion`. The host confirms permanent deletion and handles environment cleanup. |
| `api/workspace` | `workspace.list` and `workspace.register`. Request an environment through `agent.sessions.create`. Progress and cancellation belong to that call |
| `api/files` | Renderer plugins use `files.pickDirectory` to select a directory. Cancellation returns null. Workspace registration is a separate operation |
| `api/window` | Renderer plugins call `window.notify` and `window.openExternalUrl` (validated in `rendererPluginApi`) through `useWindow()`, replacing `useHostActions()` |
| `host` | Host-only assembly entry (`@cherrystudio/plugin-sdk/host` under `cherry-host`): `PluginUiHostProvider`, `PluginScopeProvider`, `AgentSessionPluginProvider`, `AgentSurfaceProvider`, `createPluginRpcClient`, `useOptionalPluginUiHostBridge`, and `usePluginScopeId` |
| `ui/agent` | Consumes the bound context from `host` (`AgentSurfaceProvider` supplies chat components only); inactive plugin scopes cannot fall back to host page permissions |
| `server/agent` | Host-initiated context collection, turn observation and workspace provisioning |

Define values in `protocol` and expose them through `@cherrystudio/plugin-sdk/api`. Before publishing the SDK, migrate all in-repository callers with each contract change. Exercise the client against a fake host without React, Electron or a database.

### How a review runs

1. GitHub selects the repository, PR and ref. Build the environment request through the [Git public contract](../feature/2026-12-03-git-github-plugins.md). Stop if the user cancels directory selection.
2. The page calls `sessions.create`. The host routes progress by operation ID, handles cancellation and commits the session and environment under the [workspace environment contract](2026-12-03-plugin-derived-workspaces.md). The provisioner rolls back created resources on failure. Release listeners when the operation ends.
3. The page can mount `AgentConversation` or call `turns.submit` directly. Copy the current selection or review into `AgentPageContext` at submission. Supply it again for another turn. Earlier content may remain in session history. The separate `agentContextProviderHook` supplies workspace context.
4. The host runs the turn. Git uses `agentTurnBeforeHook` and `agentTurnAfterHook` to capture tree snapshots. Computing snapshots requires no prompt text. Evaluate purpose and permissions separately before sharing excerpts with observers. Custom changes panels reuse [host diff rendering](2026-12-15-host-diff-surface.md).
5. Change `resourceId` on resource switches and discard late results for the old resource. Closing a page only cleans up page listeners. Cancelling an active turn requires `turns.cancel`. Deleting a session requires host confirmation.

### Custom page example

Read the current selection when submitting. The returned boolean reports acceptance. Completion is asynchronous.

```ts
import type { PluginApi } from '@cherrystudio/plugin-sdk/api'

function reviewSelection(client: PluginApi['agent'], sessionId: string, id: string, content: string) {
  return client.turns.submit(sessionId, 'Review this selection', [{ id, content }])
}
```

### Enforce boundaries

- **Compile consumers.** The production IPC client binds to `HostApiContract`. A path, its input and progress must match together. Callers cannot specify arbitrary result types. SDK fixtures cover missing operations and mismatched arguments. Run the [VCS module boundary tests](../../../../plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts) and [GitHub module boundary tests](../../../../plugins/github/src/server/__tests__/moduleBoundaries.test.ts) to check that TypeScript compiles each standalone server and UI project and rejects `@cherrystudio/plugin-sdk/host` before probing forbidden imports.
- **Review dependencies.** Keep `api/` ES-only. `plugin-contract/contract-owner` checks package imports (including `@cherrystudio/plugin-sdk/host` in plugins), provider identities and some copied protocol fields. `plugin-contract/client-owner` checks duplicate clients, contracts, host-only re-exports from `plugin-sdk/src/ui`, and retired escape hatches (`useHostActions`, `PluginHostActions`, `sendAgentPrompt`, `PluginHostBridge`, `PluginSessionHost`, `useRegisterPluginSender`). `plugin-contract/host-boundary` restricts raw transport calls and business dependencies. Static checks cannot decide whether two names represent the same business concept.
- **Verify behavior.** Compare server and window results for the same input. Keep two windows open across a plugin restart and check that new clients work, old references fail and only the initiating window receives progress. Distinguish cancellation during validation, cancellation in flight and a turn already accepted by its session.

## Alternatives considered

Exposing only a drawer limits layout. Passing host services leaks private state and IPC. Starting a runtime per observer duplicates execution. Both host components already display streaming results. Defer public subscription, reconnect and cancellation semantics until a custom transcript needs them.

## Verification

- AC1 — `packages/plugin-sdk/src/api/agent/index.ts`, `packages/plugin-sdk/src/api/index.ts`, and `src/main/ai/agents/agentPluginApi.ts` support headless turn submission with per-turn `AgentPageContext` snapshots without a mounted chat; covered by `packages/plugin-sdk/tests/unit/api.test.ts`.
- AC2 — `plugins/github/src/ui/GitHubPrAgentDrawer.tsx` and `src/renderer/services/plugins/rendererPluginApi.ts` consume shared session/workspace contracts while keeping the PR workflow owned by the plugin; covered by `plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx` and `src/renderer/services/plugins/__tests__/pluginApi.test.ts`.
- AC3 — `scripts/lint/__tests__/plugin-isolation-boundary.test.ts`, `scripts/lint/__tests__/repository-rules.test.ts`, `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`, and `plugins/github/src/server/__tests__/moduleBoundaries.test.ts` enforce forbidden imports and single-owner host contracts while allowing plugin extensions.
- AC4 — `src/main/services/plugins/registerBuiltinPlugins.ts`, `src/renderer/components/diff/LazyPluginDiffView.tsx`, and `plugins/github/src/ui/GitHubPrCodeTab.tsx` preserve `CHERRY_HOME` user asset paths and reuse host diff rendering; covered by `src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx`.
- AC5 — `packages/plugin-sdk/src/api/index.ts`, `packages/plugin-sdk/src/api/contract.ts`, and `packages/plugin-sdk/src/api/window/index.ts` provide ES-only domain contracts verified without React in `packages/plugin-sdk/tests/boundary/api.consumer.ts` and `packages/plugin-sdk/tests/boundary/dependencies.test.ts`.
- AC6 — `src/renderer/components/diff/__tests__/DiffReviewPanel.test.tsx`, `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts`, and `src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx` verify host sessions, workspaces, provisioners, and diff sources remain functional without GitHub or Git.

## Consequences

Switching resources can carry stale context into a new turn. User checkouts must survive Clear Data. A direct renderer client cannot authorize third-party processes.
