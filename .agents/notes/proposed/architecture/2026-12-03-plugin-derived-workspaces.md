# Agent Note: Plugin-provisioned derived Agent workspaces

Status: proposed

English | [中文](2026-12-03-plugin-derived-workspaces.zh.md)

## Problem

[Git and GitHub plugins](../feature/2026-12-03-git-github-plugins.md) need to run a Session in an isolated Git worktree. That Spec creates the worktree in `session.create.before`, registers it as an ordinary `type: 'user'` `agent_workspace`, and keeps the binding in plugin entity state. The host then cannot tell the directory apart from a folder the user picked:

- the worktree appears in workspace pickers and sidebar grouping as an unrelated project instead of under the repository it came from;
- nothing owns its end of life: trashing or permanently deleting the Session, purging trash, or deleting the Agent leaves the directory on disk until the user finds a plugin-specific **Remove Worktree** action;
- every other isolation mechanism (another VCS such as `jj`, a copy-on-write clone, a container volume) would have to rebuild the same create, cancel, rollback, risk check, and cleanup flow inside its own plugin.

The [plugin persistence](2026-12-03-plugin-persistence.md) substrate already commits plugin state in the same transaction as host entity creation (`PluginEntityWriteIntent`), but a pre-create transform hook has no host-owned answer for what happens to an external resource it created when the Session later goes away.

## Proposal

### 1. Host-owned derived workspace rows

- `agent_workspace.type` gains `'derived'`, with three nullable columns used only by that type: `parent_id` (the user workspace it was derived from, `ON DELETE SET NULL`), `origin` (`<pluginId>:<provisionerId>`, required exactly when `type = 'derived'`), and `released_at`.
- Derived workspaces are hidden from workspace pickers; their Sessions group under the parent workspace and carry a derived badge. Sessions bind with the ordinary `{ type: 'user', workspaceId }` source, so forks, reuse, and autonomy tools treat an unreleased derived workspace like a user workspace. A released one rejects new Sessions and stays only as history.
- The host never interprets the directory. It records which plugin owns it and asks that plugin for every directory operation.

### 2. Provisioner contract (`@cherrystudio/plugin-sdk/server/agent`)

Plugins contribute through `agentWorkspaceProvisionerToken` (`ctx.registerProvider`):

```ts
interface AgentWorkspaceProvisioner<TOptions, TState> {
  readonly id: string
  readonly labelKey: string
  readonly optionsSchema: StandardSchemaV1<unknown, TOptions>
  readonly stateSchema: StandardSchemaV1<unknown, TState>
  isApplicable(input: { parentPath }, ctx): Promise<boolean>
  provision(input: { parentPath, options, onProgress }, ctx): Promise<{
    path: string
    name: string
    state: TState
    entityWrites?: readonly PluginEntityWriteIntent[]
  }>
  rollback(input: { path, state }, ctx): Promise<void>
  inspectRelease(input: { path, state }, ctx): Promise<{ risks, options }>
  release(input: { path, state, force, options }, ctx): Promise<void>
}
```

- `provision` runs before and outside the write transaction, honours `ctx.signal`, and reports progress through `onProgress` (`agent.workspace.derived.progress`).
- The host validates `options` with `optionsSchema` before provisioning and validates stored `state` with `stateSchema` on every read, so the plugin owns the shape of both.
- The Renderer slot `agentWorkspaceProvisionerOptionsSlot` (`@cherrystudio/plugin-sdk/ui/agent`) lets a plugin render a controlled inline options control (`{ parentPath, value, onChange, disabled }`) beside the empty-session workspace mode selector below the composer (for example choosing a base ref); without a contribution the host provisions with `{}`.
- The Renderer slot `agentWorkspaceInlineStatusSlot` (`@cherrystudio/plugin-sdk/ui/agent`) lets a plugin render compact inline workspace status (`{ workspacePath, workspaceType }`, such as the current VCS branch) in that same empty-session bar when the session uses the current working copy or an existing derived workspace.

### 3. Creation, cancellation, and atomic commit

`DerivedWorkspaceService` (Main, `agent.workspace.derived.*` IpcApi routes) provisions derived workspaces and binds Sessions:

1. `agent.workspace.derived.list_by_parent` lists unreleased derived workspaces under a parent user workspace so an empty Session can switch into and reuse an existing derived workspace (via `AgentSessionService.setWorkspace`) or switch back to the parent copy without deleting the derived workspace.
2. When creating a new derived workspace via `agent.workspace.derived.create_session` (which accepts an optional `sessionId` so the UI can defer provisioning until the user sends the first message without remounting or leaving orphan placeholders): resolve the provisioner, validate options, and call `provision`. Concurrent calls with the same `operationId` share one run; `agent.workspace.derived.cancel` aborts it.
3. In one `withWriteTx`, insert the derived workspace row, either bind the existing empty `sessionId` (asserting 0 messages) or insert a new Session, and call `applyEntityWriteIntentsTx` with the host's `created-workspace` intent holding the provisioner state (namespace `agent.workspace.provisioner`, key = provisioner id) plus the plugin's own `entityWrites` (for example the `worktree` binding on `created-session`), all stamped with the provisioner's verified `pluginId`.
4. If the run was cancelled or the transaction throws after `provision` returns `{ path, state }`, the host calls `rollback` so no orphan directory survives a failed create; if `provision` itself aborts or rejects before returning `{ path, state }`, the provisioner MUST clean up any partially created external resources before rejecting.

This satisfies the persistence Spec's same-transaction rule without a `session.create.before` hook: the provisioner is the only party that creates an external resource, and the host owns its compensation.

### 4. Release

- `inspectRelease(workspaceId, excludeSessionId?)` reports whether any remaining non-permanently-deleted Session (active, settling, or restorable in Trash/Archive, excluding `excludeSessionId`) still binds this workspace (`inUse`), whether the provisioning plugin is active (`available`), and the plugin's `risks` (uncommitted changes, unpushed commits) and release `options`.
- `release(workspaceId, { keepFiles, force, options })` requires zero remaining non-permanently-deleted Session bindings (all referencing Sessions must already be permanently deleted). `keepFiles` only sets `released_at` and leaves the directory to the user, which also works while the plugin is inactive. Otherwise the plugin's `release` removes the directory; without `force` the host refuses while risks exist. The provisioner state is deleted in the same transaction that sets `released_at`.
- Trashing a Session never releases its workspace. The permanent-delete dialog for a Session in a derived workspace (when no other non-permanently-deleted Session binds it) offers **remove** (pre-checked only when there are no risks, with the risks listed) or **keep**.
- Bulk purges (`purgeSessions`, retention purge, permanent Agent deletion with its Sessions) are an explicit exception to manual confirmation limited strictly to unreferenced, **risk-free** derived workspaces: after all Sessions are permanently deleted, the sweep releases only derived workspaces with zero remaining Session bindings whose provisioner reports no risks. Any workspace with reported risks stays unreleased on disk.

### 5. Effect on the Git and GitHub plugins

`plugins/vcs` registers a `worktree` provisioner instead of creating worktrees in `session.create.before` or contributing `agent.session.createOptions` for that choice. Its `release` implements the existing **Remove Worktree** safety rules (dirty tree and `ahead > 0` become risks, `--force` only after confirmation). Its state (repository, branch, base ref) is the provisioner state stored on the derived workspace under the plugin's id, so the worktree needs no separate Session binding.

Worktrees live under `ctx.paths.data/worktrees`, and Git runs with the environment from `ctx.system.shellEnv()` and the executable from `ctx.system.findExecutable('git')`, so a GUI launch sees the user's login-shell `PATH`. These are the first filesystem and system capabilities on `ServerPluginContext`; the persistence Spec defers them until a real consumer lands, and this provisioner is that consumer. Non-worktree Git Sessions keep writing their binding through `ctx.storage.entity` as before.

## Alternatives considered

- **`session.create.before` creates the worktree and registers a `type: 'user'` workspace** (current Git Spec): rejected because the host cannot hide, group, or clean up a directory it does not know is derived, and every isolation plugin would reimplement cancellation, rollback, and release.
- **Plugin keeps all derived-directory bookkeeping in `ctx.storage` and exposes its own cleanup UI**: rejected because Session trash, purge, and Agent deletion are host flows; a plugin can only react after the fact, and the confirmation belongs in the host's permanent-delete dialog.
- **Delete the directory when the Session is trashed**: rejected because trash is reversible and the worktree may hold the only copy of uncommitted work.
- **Git-specific columns on `agent_workspace` (`branch`, `repo_common_dir`)**: rejected because the host must stay VCS-agnostic; plugin-specific state lives in plugin entity state.

## Acceptance criteria

- AC1 — A migrated populated database accepts `type = 'derived'` rows with `parent_id`, `origin`, and `released_at`, rejects a derived row without `origin`, and keeps existing rows unchanged under `setupTestDatabase()` (verification: unit)
- AC2 — Creating a Session through a provisioner commits the derived workspace, the Session, the provisioner state, and the plugin's `entityWrites` in one transaction; cancellation or failure after `provision` returns calls `rollback` and leaves no rows, and cancellation or failure before `provision` resolves cleans up any partial external resources inside the provisioner (verification: unit)
- AC3 — Release refuses while any remaining non-permanently-deleted Session (including trashed/archived restorable Sessions) references the workspace, refuses reported risks without `force`, supports `keepFiles` while the plugin is inactive, and removes the provisioner state with `released_at` (verification: unit)
- AC4 — Bulk purges release only unreferenced derived workspaces whose provisioner reports no risks; trash never releases one (verification: unit)
- AC5 — On an empty user- or derived-workspace Session, the Agent UI renders an inline bar below the composer to switch between the current working copy, applicable provisioners (deferring provisioning until the first message is sent, with progress and cancel), and existing unreleased derived workspaces, renders inline options via `agentWorkspaceProvisionerOptionsSlot` and inline status via `agentWorkspaceInlineStatusSlot`, groups derived Sessions under their parent, and offers remove or keep with the plugin's risks in the permanent-delete dialog (verification: renderer)

## Risks

- A plugin that stays disabled leaves its derived directories unreleasable except through `keepFiles`; the host lists them but cannot remove files it does not understand.
- `provision` may leave a partial directory if the plugin crashes before returning; that cleanup stays inside the plugin because the host never learned the path.
- Adding a workspace type touches every `type` switch in workspace pickers, Session grouping, and autonomy tools; each must treat `derived` like `user` for reads and exclude it from selection.
