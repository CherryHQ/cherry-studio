# Agent Note: Plugin-provisioned Agent workspace environments

Status: proposed

English | [中文](2026-12-03-plugin-derived-workspaces.zh.md)

## Problem

[Git and GitHub plugins](../feature/2026-12-03-git-github-plugins.md) need to run a Session in an isolated Git worktree. Creating the worktree in `session.create.before` and registering it as an ordinary `type: 'user'` `agent_workspace` with only plugin entity state creates three structural problems:

- the worktree appears in workspace pickers and sidebar grouping as an unrelated project instead of staying under the workspace it came from;
- nothing owns its end of life: trashing or permanently deleting the Session, purging trash, or deleting the Agent leaves the directory on disk until the user finds a plugin-specific **Remove Worktree** action;
- every other isolation mechanism (another VCS such as `jj`, a copy-on-write clone, a container volume) would have to rebuild the same create, cancel, rollback, risk check, and cleanup flow inside its own plugin.

Overloading `agent_workspace` itself with a third `type = 'derived'` plus nullable `parent_id` / `origin` / `released_at` columns also leaks a separate runtime concept into the project/workspace table, forces every workspace `type` switch and picker/grouping query to filter out derived rows, and collides with future multi-directory workspace support.

The [plugin persistence](2026-12-03-plugin-persistence.md) substrate already commits plugin state in the same transaction as host entity creation (`PluginEntityWriteIntent`), so the host needs a dedicated, VCS-agnostic entity for plugin-provisioned execution environments while keeping `agent_workspace` strictly for logical user and system workspaces.

## Proposal

### 1. Host-owned `agent_workspace_environment` rows and `agent_session.environment_id`

- `agent_workspace` stays untouched (`type` remains strictly `'user' | 'system'`, with no `derived` type or parent/release columns).
- Add a dedicated host table `agent_workspace_environment`:
  - `id` (UUID primary key)
  - `workspace_id` (`FK -> agent_workspace.id ON DELETE SET NULL`, indexed)
  - `name` (`text NOT NULL`)
  - `path` (`text NOT NULL UNIQUE`)
  - `plugin_id` (`text NOT NULL`) and `provisioner_id` (`text NOT NULL`) identifying the owning plugin and provisioner explicitly
  - `released_at` (nullable timestamp; `NULL` means active/reusable, non-null means released history)
  - `created_at`, `updated_at`
- Add one nullable foreign key `agent_session.environment_id` (`FK -> agent_workspace_environment.id ON DELETE SET NULL`, indexed).
  - `agent_session.workspace_id` **always** points to the top-level `agent_workspace`. Sidebar grouping, workspace pickers, and workspace selectors work naturally with zero `derived` filters.
  - A shared helper `getSessionWorkingDirectory(session)` returns `session.environment?.path ?? session.workspace.path`. All Agent runtimes, MCP workspace resolution, prompt context, file trees, and inline status UI read the working directory through this helper.
  - Switching an empty Session's workspace to a different `workspace_id` clears `environment_id = NULL`.
  - A released environment rejects new Session bindings and remains only as history.
- Extend `EntityType` with `'workspace_environment'` and `PluginEntityWriteIntent['target']` with `'created-environment'` so provisioner state is stored in `plugin_entity_state` against the environment entity and purged on release or deletion.
- The host never interprets the directory. It records `(plugin_id, provisioner_id)` and asks that plugin for every directory operation.
- **Future multi-directory evolution**: when a workspace supports multiple root folders, `agent_workspace_environment` can add `source_root_path` and Sessions can move from the single `environment_id` FK to an `agent_session_environment` join table without touching `agent_workspace`.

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

- `provision` runs before and outside the write transaction, honours `ctx.signal`, and reports progress through `onProgress` (`agent.workspace.environment.progress`).
- The host validates `options` with `optionsSchema` before provisioning and validates stored `state` with `stateSchema` on every read, so the plugin owns the shape of both.
- The Renderer slot `agentWorkspaceProvisionerOptionsSlot` (`@cherrystudio/plugin-sdk/ui/agent`) lets a plugin render a controlled inline options control (`{ parentPath, value, onChange, disabled }`) beside the empty-session workspace mode selector below the composer (for example choosing a base ref); without a contribution the host provisions with `{}`.
- The Renderer slot `agentWorkspaceInlineStatusSlot` (`@cherrystudio/plugin-sdk/ui/agent`) lets a plugin render compact inline workspace status (`{ workspacePath, isIsolated }`, such as the current VCS branch) in that same empty-session bar when the session uses the current working copy or an existing environment.

### 3. Creation, cancellation, and atomic commit

`WorkspaceEnvironmentService` (Main, `agent.workspace.environment.*` IpcApi routes) provisions environments and binds Sessions:

1. `agent.workspace.environment.list_by_workspace` lists unreleased environments under a user workspace so an empty Session can bind to and reuse an existing environment (or switch back to the working copy with `environmentId: null`) via `agent.workspace.environment.set_session_environment` without touching `agent_session.workspace_id` or deleting the environment.
2. When creating a new environment via `agent.workspace.environment.create_session` (which accepts an optional `sessionId` so the UI can defer provisioning until the user sends the first message without remounting or leaving orphan placeholders): resolve the provisioner, validate options, and call `provision`. Concurrent calls with the same `operationId` share one run; `agent.workspace.environment.cancel` aborts it.
3. In one `withWriteTx`, insert the `agent_workspace_environment` row, either bind `environment_id` on the existing empty `sessionId` (asserting 0 messages and matching `workspace_id`) or insert a new Session with `workspace_id = parentWorkspaceId` and `environment_id = env.id`, and call `applyEntityWriteIntentsTx` with the host's `created-environment` intent holding the provisioner state (namespace `agent.workspace.provisioner`, key = provisioner id) plus the plugin's own `entityWrites`, all stamped with the provisioner's verified `pluginId`.
4. If the run was cancelled or the transaction throws, call `rollback` so no orphan directory survives a failed create.

This satisfies the persistence Spec's same-transaction rule without a `session.create.before` hook: the provisioner is the only party that creates an external resource, and the host owns its compensation.

### 4. Release

- `inspectRelease(environmentId, excludeSessionId?)` reports whether any remaining non-permanently-deleted Session (active, settling, or restorable in Trash/Archive, excluding `excludeSessionId`) still binds this environment (`inUse`), whether the provisioning plugin is active (`available`), and the plugin's `risks` (uncommitted changes, unpushed commits) and release `options`.
- `release(environmentId, { keepFiles, force, options })` requires zero remaining non-permanently-deleted Session bindings (all referencing Sessions must already be permanently deleted). `keepFiles` only sets `released_at` and leaves the directory to the user, which also works while the plugin is inactive. Otherwise the plugin's `release` removes the directory; without `force` the host refuses while risks exist. The provisioner state is deleted in the same transaction that sets `released_at`.
- Trashing a Session never releases its environment. The permanent-delete dialog for a Session bound to an unreleased environment (when no other non-permanently-deleted Session binds it) offers **remove** (pre-checked only when there are no risks, with the risks listed) or **keep**.
- Bulk purges (`purgeSessions`, retention purge, permanent Agent deletion with its Sessions) are an explicit exception to manual confirmation limited strictly to unreferenced, **risk-free** environments: after all Sessions are permanently deleted, the sweep releases only environments with zero remaining Session bindings whose provisioner reports no risks. Any environment with reported risks stays unreleased on disk.

### 5. Effect on the Git and GitHub plugins

`plugins/vcs` registers a `worktree` provisioner instead of creating worktrees in `session.create.before` or contributing `agent.session.createOptions` for that choice. Its `release` implements the existing **Remove Worktree** safety rules and removes only the local worktree (never remote branches): a clean worktree with zero uncommitted changes (`dirtyCount === 0`, excluding `.gitignore`'d build artifacts such as `node_modules/`/`dist/`) and zero unpushed commits (`ahead === 0` — i.e., pushed to upstream/remote or merged) is risk-free for bulk-purge sweep, while any uncommitted change or `ahead > 0` becomes a risk (`--force` only after confirmation). Managed worktree provisioning/identity state (`repoRoot`, `commonDir`, `branch`, `baseRef`, `branchCreatedByCherry`) is the provisioner state stored on the `workspace_environment` entity (`agent.workspace.provisioner`) under the plugin's id, so worktree identity needs no duplicate Session binding.

Worktrees live under `ctx.paths.data/worktrees`, and Git runs with the environment from `ctx.system.shellEnv()` and the executable from `ctx.system.findExecutable('git')`, so a GUI launch sees the user's login-shell `PATH`. These are the first filesystem and system capabilities on `ServerPluginContext`; the persistence Spec defers them until a real consumer lands, and this provisioner is that consumer. User-selected `targetBranch` overrides (for both worktree and non-worktree Git Sessions) and non-worktree Git bindings live on session-scoped entity state (`ctx.storage.entity`).

## Alternatives considered

- **`session.create.before` creates the worktree and registers a `type: 'user'` workspace**: rejected because the host cannot hide, group, or clean up a directory it does not know is an execution environment, and every isolation plugin would reimplement cancellation, rollback, and release.
- **Overloading `agent_workspace` with `type = 'derived'`, `parent_id`, `origin`, and `released_at`**: rejected because it mixes logical user workspaces with disposable execution environments in one table, requires filtering `derived` rows out of pickers and sidebar grouping, requires a SQLite table rebuild of `agent_workspace`, and blocks clean multi-directory evolution.
- **Plugin keeps all environment bookkeeping in `ctx.storage` and exposes its own cleanup UI**: rejected because Session trash, purge, and Agent deletion are host flows; a plugin can only react after the fact, and the confirmation belongs in the host's permanent-delete dialog.
- **Delete the directory when the Session is trashed**: rejected because trash is reversible and the worktree may hold the only copy of uncommitted work.
- **Git-specific columns on `agent_workspace_environment` (`branch`, `repo_common_dir`)**: rejected because the host must stay VCS-agnostic; plugin-specific state lives in plugin entity state.

## Acceptance criteria

- AC1 — A migrated populated database creates `agent_workspace_environment`, adds nullable `agent_session.environment_id`, keeps `agent_workspace` untouched, and preserves existing rows under `setupTestDatabase()` (verification: unit)
- AC2 — Creating a Session through a provisioner commits the `agent_workspace_environment` row, the Session (`workspace_id` on the parent workspace and `environment_id` on the environment), the provisioner state on `'workspace_environment'`, and the plugin's `entityWrites` in one transaction; cancellation or failure after `provision` returns calls `rollback` and leaves no rows, and cancellation or failure before `provision` resolves cleans up any partial external resources inside the provisioner (verification: unit)
- AC3 — Release refuses while any remaining non-permanently-deleted Session (including trashed/archived restorable Sessions) references the environment, refuses reported risks without `force`, supports `keepFiles` while the plugin is inactive, and removes the provisioner state with `released_at` (verification: unit)
- AC4 — Bulk purges release only unreferenced environments whose provisioner reports no risks; trash never releases one (verification: unit)
- AC5 — On an empty user-workspace Session, the Agent UI renders an inline bar below the composer to switch between the current working copy, applicable provisioners (deferring provisioning until the first message is sent, with progress and cancel), and existing unreleased environments, renders inline options via `agentWorkspaceProvisionerOptionsSlot` and inline status via `agentWorkspaceInlineStatusSlot`, keeps Sessions grouped under their workspace naturally, and offers remove or keep with the plugin's risks in the permanent-delete dialog (verification: renderer)

## Risks

- A plugin that stays disabled leaves its environment directories unreleasable except through `keepFiles`; the host lists them but cannot remove files it does not understand.
- `provision` may leave a partial directory if the plugin crashes before returning; that cleanup stays inside the plugin because the host never learned the path.
- Execution-path consumers across Main and Renderer must read `getSessionWorkingDirectory(session)` rather than `session.workspace.path` directly so isolated Sessions run, inspect files, and build prompts against `session.environment.path` while logical grouping continues to read `session.workspace`.
