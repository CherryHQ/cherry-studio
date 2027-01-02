# Agent Note: Plugin-provisioned Agent workspace environments

Status: implemented

English | [中文](2026-12-03-plugin-derived-workspaces.zh.md)

## Problem

[Git and GitHub plugins](../feature/2026-12-03-git-github-plugins.md) need to run a Session in an isolated Git worktree. Creating the worktree in `session.create.before` and registering it as an ordinary `type: 'user'` `agent_workspace` with only plugin entity state creates three structural problems:

- the worktree appears in workspace pickers and sidebar grouping as an unrelated project instead of staying under the workspace it came from;
- nothing owns its end of life: trashing or permanently deleting the Session, purging trash, or deleting the Agent leaves the directory on disk until the user finds a plugin-specific **Remove Worktree** action;
- every other isolation mechanism (another VCS such as `jj`, a copy-on-write clone, a container volume) would have to rebuild the same create, cancel, rollback, risk check, and cleanup flow inside its own plugin.

Overloading `agent_workspace` itself with a third `type = 'derived'` plus nullable `parent_id` / `origin` / `released_at` columns also leaks a separate runtime concept into the project/workspace table, forces every workspace `type` switch and picker/grouping query to filter out derived rows, and collides with future multi-directory workspace support.

The [plugin persistence](2026-12-03-plugin-persistence.md) substrate already commits plugin state in the same transaction as host entity creation (`PluginEntityWriteIntent`), so the host needs a dedicated, VCS-agnostic entity for plugin-provisioned execution environments while keeping `agent_workspace` strictly for logical user and system workspaces.

## Decision

### 1. Host-owned `agent_workspace_environment` rows and `agent_session.environment_id`

- `agent_workspace` stays untouched (`type` remains strictly `'user' | 'system'`, with no `derived` type or parent/release columns).
- Add a dedicated host table `agent_workspace_environment`:
  - `id` (UUID primary key)
  - `workspace_id` (`FK -> agent_workspace.id ON DELETE SET NULL`, indexed; deleting a parent `agent_workspace` cascades its Sessions and sets `workspace_id = NULL`, then triggers `releaseUnreferenced` so only risk-free unreferenced environments release while risky directories remain on disk)
  - `name` (`text NOT NULL`)
  - `path` (`text NOT NULL UNIQUE`)
  - `plugin_id` (`text NOT NULL`) and `provisioner_id` (`text NOT NULL`) identifying the owning plugin and provisioner explicitly
  - `provisioner_state_json` (nullable `text`; host-owned opaque lifecycle/release state validated by `stateSchema`, surviving `plugin.clear_data` until release)
  - `released_at` (nullable timestamp; `NULL` means active/reusable, non-null means released history)
  - `created_at`, `updated_at`
- Add one nullable foreign key `agent_session.environment_id` (`FK -> agent_workspace_environment.id ON DELETE SET NULL`, indexed).
  - `agent_session.workspace_id` **always** points to the top-level `agent_workspace`. Sidebar grouping, workspace pickers, and workspace selectors work naturally with zero `derived` filters.
  - A shared helper `getSessionWorkingDirectory(session)` returns `session.environment?.path ?? session.workspace.path`. All Agent runtimes, MCP workspace resolution, prompt context, file trees, and inline status UI read the working directory through this helper.
  - Switching an empty Session's workspace to a different `workspace_id` clears `environment_id = NULL`.
  - A released environment rejects new Session bindings and remains only as history.
- Extend `EntityType` with `'workspace_environment'` and `PluginEntityWriteIntent['target']` with `'created-environment'` so optional plugin-owned annotations live in `plugin_entity_state` (purged on environment deletion or `plugin.clear_data`), while the provisioner's opaque lifecycle/release state is stored on the host `agent_workspace_environment.provisioner_state_json` column (surviving `plugin.clear_data` and cleared only when `released_at` is set).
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
- The Renderer slot `agentWorkspaceProvisionerOptionsSlot` (`src/renderer/utils/agentPluginSlots.ts`) lets a plugin render a controlled inline options control (`{ parentPath, value, onChange, disabled }`) beside the empty-session workspace mode selector below the composer (for example choosing a base ref); without a contribution the host provisions with `{}`.
- The Renderer slot `agentWorkspaceInlineStatusSlot` (`src/renderer/utils/agentPluginSlots.ts`) lets a plugin render compact inline workspace status (`{ workspacePath, isIsolated }`, such as the current VCS branch) in that same empty-session bar when the session uses the current working copy or an existing environment.

### 3. Creation, cancellation, and atomic commit

`WorkspaceEnvironmentService` (Main, `agent.workspace.environment.*` IpcApi routes) provisions environments and binds Sessions:

1. `agent.workspace.environment.list_by_workspace` lists unreleased environments under a user workspace so an empty Session can bind to and reuse an existing environment (or switch back to the working copy with `environmentId: null`) via `agent.workspace.environment.set_session_environment` without touching `agent_session.workspace_id` or deleting the environment.
2. When creating a new environment via `agent.workspace.environment.create_session` (which accepts an optional `sessionId` so the UI can defer provisioning until the user sends the first message without remounting or leaving orphan placeholders): resolve the provisioner, validate options, and call `provision`. Concurrent calls with the same `operationId` share one run; `agent.workspace.environment.cancel` aborts it.
3. In one `withWriteTx`, insert the `agent_workspace_environment` row with the serialized `provisioner_state_json`, either bind `environment_id` on the existing empty `sessionId` (asserting 0 messages and matching `workspace_id`) or insert a new Session with `workspace_id = parentWorkspaceId` and `environment_id = env.id`, and (when `entityWrites` is non-empty) call `applyEntityWriteIntentsTx` with `{ 'created-session', 'created-workspace', 'created-environment' }` stamped with the provisioner's verified `pluginId`.
4. If the run was cancelled or the transaction throws, call `rollback` so no orphan directory survives a failed create.

This satisfies the persistence Spec's same-transaction rule without a `session.create.before` hook: the provisioner is the only party that creates an external resource, and the host owns its compensation. Cross-window workspace capability caching (`WorkspaceEnvironmentCatalogService`), `agent.session.forkTargets` menu projection, and transactional Session Fork target provisioning (`AgentSessionForkOperations`) are specified in [unified renderer contribution kernel](../../implemented/architecture/2026-12-16-renderer-contribution-architecture.md).

### 4. Release

- `getReleaseState(environmentId, excludeSessionId?)` performs a fast, non-VCS eligibility check (SQLite + plugin registry only) returning whether any remaining non-permanently-deleted Session still binds this environment (`inUse`) and whether the provisioning plugin is active (`available`).
- `inspectRelease(environmentId, excludeSessionId?)` additionally invokes the provisioner to report `risks` (uncommitted changes, unpushed commits, initialized submodules, locked/inaccessible worktree) and release `options`.
- `release(environmentId, { keepFiles, force, options })` requires zero remaining non-permanently-deleted Session bindings (all referencing Sessions must already be permanently deleted). `keepFiles` only sets `released_at` and leaves the directory to the user, which also works while the plugin is inactive. Otherwise the plugin's `release` removes the directory; without `force` the host refuses while risks exist. `provisioner_state_json` is cleared on the host row in the same transaction that sets `released_at`.
- Trashing a Session never releases its environment. The permanent-delete dialog for a Session bound to an unreleased environment (when no other non-permanently-deleted Session binds it) uses `getReleaseState` so confirmation never blocks on VCS inspection: it pre-checks **remove** (which schedules `release_async` in the background after deletion) or records `keepFiles` when unchecked.
- Async cleanup (`release_async` after permanent Session deletion) and bulk purges (`purgeSessions`, retention purge, permanent Agent deletion with its Sessions, and parent `agent_workspace` deletion) converge on `releaseUnreferenced`: each unreferenced environment runs a single `inspectRelease` + `release` pass under a bounded 15 s cancellation budget (`ctx.signal`). Release and path reservations stay held until the provider settles so an older provider that ignores cancellation during destructive `release()` cannot race with a competing release. Clean environments with zero ordinary workspace claims are released automatically; when cleanup is blocked by risks, times out, or throws an error, the environment stays unreleased on disk and Main emits `agent.workspace.environment.cleanup_failed` to the originating window (or Main) so the user can inspect the reason and click **Delete anyway**. Clicking **Delete anyway** forwards `confirmedRisks` to revalidate before removal (refreshing the notification if new risks appear, and authorizing uninspected forced removal via `allowUninspectedForce` only when confirmed from a timeout/error notice).

### 5. Effect on the Git and GitHub plugins

`plugins/vcs` registers a `worktree` provisioner instead of creating worktrees in `session.create.before` or contributing `agent.session.createOptions` for that choice. Its `release` implements the existing **Remove Worktree** safety rules and removes only the local worktree (never remote branches): a worktree following standard Git clean semantics (`dirtyCount === 0` via `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none`, meaning zero tracked modifications or non-ignored untracked files; all `.gitignore`'d files are non-blocking and removed alongside the disposable checkout on non-forced `git worktree remove`) and zero unpushed commits (`ahead === 0` — i.e., pushed to upstream/remote or merged) is risk-free for async cleanup, while any uncommitted change, initialized submodule, locked state, or `ahead > 0` becomes a risk (`force: true` only after explicit confirmation such as **Delete anyway**). On forced release (`force: true`), `release` uses `git worktree remove --force --force` with a bounded timeout, falls back to direct directory + `.git/worktrees/<name>` cleanup only after proving both managed-root containment (`assertInsideManagedRoot`) and bidirectional linked-worktree ownership against `state.commonDir` (preserving replacement clones or ambiguous directories), and honors `worktreeDeleteBranchDefault` when options are omitted (`always` force-deletes, `never` retains, and `when-safe` retains unmerged branches while deleting only branches reachable from a retained ref). Users who need to preserve `.gitignore`'d files (such as local drafts or `.env.local`) should choose **Keep Files** or store them outside disposable worktrees. Managed worktree provisioning/identity state (`repoRoot`, `commonDir`, `branch`, `baseRef`, `branchCreatedByCherry`, `managedRoot`) is stored on `agent_workspace_environment.provisioner_state_json` (surviving `plugin.clear_data`), where `managedRoot` preserves the creation-time validated root so release succeeds even after `Clear Data` or changing `worktree.rootDir`.

The host maps `ctx.paths.userAssets` to `CHERRY_HOME/worktrees` for Git and reserves a separate `CHERRY_HOME/repos` for GitHub. Both belong to the user and survive clearing data and uninstalling plugins. Use legacy `ctx.paths.data/worktrees` only to recognize and release existing environments. Login environments can contain credentials. Restrict `ctx.system.shellEnv()` to trusted built-ins. Third parties require host-authorized execution. Git runs with the environment from `ctx.system.shellEnv()` and the executable from `ctx.system.findExecutable('git')`, so a GUI launch sees the user's login-shell `PATH`. In addition, `Clear Data` protects all recorded `agent_workspace_environment` paths for the plugin (including `keepFiles`-released entries under legacy `ctx.paths.data/worktrees` roots), matching [module boundaries](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md). These are the first filesystem and system capabilities on `ServerPluginContext`; the persistence Spec defers them until a real consumer lands, and this provisioner is that consumer. User-selected `targetBranch` overrides (for both worktree and non-worktree Git Sessions) and non-worktree Git bindings live on session-scoped entity state (`ctx.storage.entity`).

## Alternatives considered

- **`session.create.before` creates the worktree and registers a `type: 'user'` workspace**: rejected because the host cannot hide, group, or clean up a directory it does not know is an execution environment, and every isolation plugin would reimplement cancellation, rollback, and release.
- **Overloading `agent_workspace` with `type = 'derived'`, `parent_id`, `origin`, and `released_at`**: rejected because it mixes logical user workspaces with disposable execution environments in one table, requires filtering `derived` rows out of pickers and sidebar grouping, requires a SQLite table rebuild of `agent_workspace`, and blocks clean multi-directory evolution.
- **Plugin keeps all environment bookkeeping in `ctx.storage` and exposes its own cleanup UI**: rejected because Session trash, purge, and Agent deletion are host flows; a plugin can only react after the fact, and the confirmation belongs in the host's permanent-delete dialog.
- **Delete the directory when the Session is trashed**: rejected because trash is reversible and the worktree may hold the only copy of uncommitted work.
- **Git-specific columns on `agent_workspace_environment` (`branch`, `repo_common_dir`)**: rejected because the host must stay VCS-agnostic; plugin-specific state lives in plugin entity state.

## Verification

- AC1 — `migrations/sqlite-drizzle/0056_agent_workspace_environment.sql` and `src/main/data/db/schemas/agentWorkspaceEnvironment.ts` create `agent_workspace_environment` and add nullable `agent_session.environment_id` while leaving `agent_workspace` unchanged; covered by `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts` and `src/main/data/services/__tests__/AgentWorkspaceService.test.ts`.
- AC2 — `src/main/ai/agents/WorkspaceEnvironmentService.ts` and `plugins/vcs/src/server/worktreeProvisioner.ts` commit `agent_workspace_environment`, Session binding, and optional `entityWrites` atomically with cancellation and rollback handling; covered by `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts` and `plugins/vcs/src/server/__tests__/worktreeProvisioner.test.ts`.
- AC3 — `src/main/ai/agents/WorkspaceEnvironmentService.ts` and `src/main/data/services/AgentWorkspaceEnvironmentService.ts` enforce active/restorable Session checks, non-force risk refusal, `keepFiles` while inactive, `provisioner_state_json` clearing on release, and `plugin.clear_data` survival; covered by `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts` and `plugins/vcs/src/server/__tests__/worktreeProvisioner.test.ts`.
- AC4 — `src/main/ai/agents/WorkspaceEnvironmentService.ts` async cleanup and bulk-purge sweep release only unreferenced risk-free environments in a single `inspectRelease` + `release` pass under a bounded timeout, emit `agent.workspace.environment.cleanup_failed` on risks/timeout/error for **Delete anyway** forced removal (`src/renderer/hooks/useWorkspaceEnvironmentCleanupNotification.tsx`), and keep environments intact on trash; covered by `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts`, `src/renderer/components/chat/__tests__/DeleteConversationOwnerConfirmDialog.test.tsx`, and `src/renderer/hooks/__tests__/useWorkspaceEnvironmentCleanupNotification.test.tsx`.
- AC5 — `src/renderer/pages/agents/components/WorkspaceEnvironmentAction.tsx`, `src/renderer/pages/agents/components/ForkSessionDialog.tsx`, `src/renderer/utils/agentPluginSlots.ts`, and `src/renderer/components/plugins/versionControl/addVersionControls.tsx` wire `agentWorkspaceProvisionerOptionsSlot` and `agentWorkspaceInlineStatusSlot`; covered by `src/renderer/pages/agents/components/__tests__/WorkspaceEnvironmentAction.test.tsx`, `src/renderer/pages/agents/components/__tests__/ForkSessionDialog.test.tsx`, and `src/renderer/components/plugins/versionControl/__tests__/GitBranchStatusPill.test.tsx`.

## Consequences

- A plugin that stays disabled leaves its environment directories unreleasable except through `keepFiles`; the host lists them but cannot remove files it does not understand.
- `provision` may leave a partial directory if the plugin crashes before returning; that cleanup stays inside the plugin because the host never learned the path.
- Execution-path consumers across Main and Renderer must read `getSessionWorkingDirectory(session)` rather than `session.workspace.path` directly so isolated Sessions run, inspect files, and build prompts against `session.environment.path` while logical grouping continues to read `session.workspace`.
- Deleting a parent `agent_workspace` with an unmerged/dirty environment leaves that directory unreleased on disk at `workspace_id = NULL` without a workspace-scoped UI entry until manually removed or recovered by a future orphan-environment management view; non-forced `git worktree remove` also removes `.gitignore`'d files inside clean checkouts unless retained with **Keep Files**.
