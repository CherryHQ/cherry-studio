# Agent Note: Git (`VcsProvider`) and GitHub (`CodeHostingProvider`) built-in plugins

Status: proposed

English | [中文](2026-12-03-git-github-plugins.zh.md)

## Problem

Cherry Studio's Agent workspace executes coding tasks across Pi Durable, Claude Code, Codex, and ACP runtimes, but lacks integrated version control, Git worktree workflows, per-turn change review, and GitHub Pull Request operations. Users must leave Cherry for terminals and browsers to inspect diffs by turn/stage/commit, track reviewed files, diagnose failing CI logs, resolve merge conflicts, review or merge PRs, and isolate tasks in feature worktrees against a target branch.

Putting all Git and GitHub logic directly into [AgentRightPane.tsx](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx) (already ~2,000 lines) would create tight vendor coupling. Because Git and GitHub are **internal built-in plugins** first, this Spec intentionally skips external package installation/uninstallation, public ABI stability guarantees, and direct plugin-to-plugin communication (owned or deferred in [module boundaries](../architecture/2026-12-02-plugin-module-boundaries.md)) and focuses squarely on **business logic, data semantics, Main/Renderer plugin boundaries, IPC transport, Context/Hooks, Settings slots, and edge cases**.

This proposal partially supersedes the passive-only worktree restriction in [session worktree indicator](2026-11-13-session-worktree-indicator.md) for Cherry-managed worktree sessions while retaining its canonical Git validation, detached-HEAD handling, external-invalidation detection, and non-destructive session trash guards. Optional GitHub Agent Skills or MCP servers remain decoupled and out of scope for v1.

For UI rendering and right-panel review ownership, [host diff surface](../architecture/2026-12-15-host-diff-surface.md) partially supersedes this proposal: the host owns the shared `@pierre/diffs` adapter, worker pool, generic `Changes` / review diff panel shell, in-memory non-VCS turn/tool diff aggregation, and line-level composer commenting, while `plugins/vcs` and `plugins/code-hosting` supply diff scopes, files, and domain actions through `agentDiffSourcePoint` instead of importing `@pierre/diffs` directly.

## Proposal

### 1. Package layout, process boundaries, and IPC transport

First-party built-in plugins live in physically isolated workspace packages under `plugins/*` (added to `pnpm-workspace.yaml`, mirroring VS Code's `extensions/*`) with **zero `@main/*` or `@renderer/*` imports**. Do **not** create a separate kitchen-sink `packages/ui-slots` package; Command, Menu, and QuickPanel stay in their existing `src/renderer/` owners.

```text
packages/
  plugin-sdk/          # Pure host platform SDK: ., /server, /server/session, /server/agent, /ui, /ui/agent

plugins/
  vcs/                 # @cherrystudio/plugin-vcs (exports: ./contract, ./server, ./ui)
    src/contract/      # Pure VcsProvider SPI types & vcsProviderToken (zero Node/React/runtime deps)
    src/shared/        # Pure DTOs & oRPC router contracts (no Node or React)
    src/server/        # Main entry: defineServerPlugin — built-in Git adapter, worktree/snapshot hooks, oRPC router, prompt context
    src/ui/            # Renderer entry: defineUiPlugin — VCS diff source (agentDiffSourcePoint), Worktree/TargetBranch UI, VCS settings
  code-hosting/        # @cherrystudio/plugin-code-hosting (exports: ./contract, ./server, ./ui)
    src/contract/      # Pure CodeHostingProvider SPI types & codeHostingProviderToken
    src/shared/        # Pure DTOs & oRPC router contracts
    src/server/        # Main entry: defineServerPlugin — built-in GitHub adapter, dual auth, oRPC router, PR prompt context
    src/ui/            # Renderer entry: defineUiPlugin — generic PR panel, Agent handoff, Code Hosting settings
```

- **Main-process host vs domain plugins (zero domain services in `src/main/`)**:
  - `PluginRegistryService` (host): minimal domain-agnostic host loading `plugins/*` `server` entries (`ProviderToken` registry via `registerProvider`/`getProviders`, typed `HookRegistry`, and oRPC `PluginRpcRouterRegistry`). Host code owns **no** `VcsService`, `CodeHostingService`, or `vcs.*` / `code_hosting.*` IPC tables.
  - `plugins/vcs` (`server/`, built-in Git adapter under `providers/git/`): executes Git via `execFile` argument arrays (system `PATH` with Windows MinGit fallback, `--` path separators, `GIT_TERMINAL_PROMPT=0`, `--no-optional-locks` on read queries, per-`repoCommonDir` serialization on mutating commands), manages worktrees and cached per-turn snapshots, registers `vcsProviderToken`, and serves VCS diff scopes and actions to the host `Changes` panel via `agentDiffSourcePoint` over its own oRPC router. Future VCS plugins (e.g., `plugins/jj`) import `@cherrystudio/plugin-vcs/contract` and register additional `VcsProvider` implementations onto the same diff contribution contract.
  - `plugins/code-hosting` (`server/`, built-in GitHub adapter under `providers/github/`): matches workspace remotes through registered `CodeHostingProvider` instances, manages GitHub auth (`cli` auto-reuse, RFC 8628 Device Flow, PAT in unified SQLite `authConfig`), calls GitHub REST/GraphQL over host-brokered `fetch` (respecting `ProxyService`), caches remote PR/CI/timeline projections, registers `codeHostingProviderToken`, and serves `PR` UI via its own oRPC router. Future hosting plugins (e.g., `plugins/gitlab`) register onto `codeHostingProviderToken` to reuse the same PR UI.
- **IPC transport (zero new raw Electron channels, zero `src/preload/ipc.ts` edits)**:
  - **Unified plugin RPC funnel (oRPC over `IpcApi`)**: `plugin.rpc.call`, `plugin.rpc.cancel`, and `plugin.event` over [IpcApiService.ts](../../../../src/main/ipc/IpcApiService.ts) back an oRPC `IpcApiLink` / `RPCHandler`, letting each plugin define `@orpc/contract` routers (validated with `@standard-schema/spec`) in `shared/`, register implementations in `server/`, and call them from `ui/` via `import type` oRPC Proxy clients (`usePluginRpcClient` / `usePluginEvent`, zero Zod runtime in Renderer) without hand-rolling an RPC framework or adding per-domain host IPC tables.
  - **Weak cross-plugin collaboration via `./contract` only**: `plugins/code-hosting` never imports `plugins/vcs`'s `./server` or `./ui`; it imports only `vcsProviderToken` and types from `@cherrystudio/plugin-vcs/contract` and queries `ctx.getProviders(vcsProviderToken)` through the host, degrading gracefully to `[]` if `plugins/vcs` is disabled.

### 2. Frontend plugin contract (`@cherrystudio/plugin-sdk/ui`), Settings slots, Context, and Hooks

Because isolated `plugins/*` UI packages cannot import `@renderer/*`, a bare `SlotRegistry` is not enough. Capabilities split cleanly by **process** and **lifecycle phase**:

| Capability | Process & phase | Exposed shape | Cherry host bridge |
| --- | --- | --- | --- |
| `VcsProvider` / `CodeHostingProvider` | Main (boot setup) | Domain-owned `ProviderToken` (`vcsProviderToken` / `codeHostingProviderToken` exported from `./contract`) via `ctx.registerProvider(token, impl)` & `ctx.getProviders(token)` | `PluginRegistryService` |
| Turn & session hooks (`sessionBeforeCreateHook`, `sessionCreatedHook`, `agentTurnBeforeHook`, `agentTurnAfterHook`) | Main (boot setup) | Domain-owned typed Hook Tokens via `ctx.hooks.tap(token, fn)` (no monolithic global hook map) | [AgentSessionRuntimeService.ts](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts), `AgentSessionService` |
| Agent Prompt Context injection (`agentContextProviderHook`) | Main (boot setup) | Collector Hook Token via `ctx.hooks.tap(agentContextProviderHook, fn)` | `AgentChatContextProvider` (injects branch/target/worktree/conflict status + optional PR summary) |
| Typed UI slots (`agentRightPanelSlot`, `agentDiffSourcePoint`, `agentSessionHeaderSlot`, `agentSessionSidebarBadgeSlot`, `agentWorkspaceProvisionerOptionsSlot`, `settingsPage`) | Renderer (boot setup) | Domain-owned `SlotToken` (`@cherrystudio/plugin-sdk/ui/agent`) via `ctx.slots.register(token, contribution)` (all wrapped in host `ErrorBoundary`) | [RightPanel.tsx](../../../../src/renderer/components/chat/panes/Shell/RightPanel.tsx), `DiffReviewPanel.tsx`, [SettingsPage.tsx](../../../../src/renderer/pages/settings/SettingsPage.tsx), `AgentChat` |
| UI Context Keys (auto-scoped `plugin.<pluginId>.<key>`, e.g., `plugin.builtin.vcs.isRepo`, `plugin.builtin.code-hosting.hasPr`) | Renderer (component render) | `usePluginContextKey(pluginId, key, value)` stacked registration (auto-scoped and auto-released on unmount/disable) | [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx) |
| Commands, QuickPanel entries & plugin i18n | Renderer (boot setup) | `ctx.commands.register(...)`, `ctx.i18n.registerLoaders(...)` / `registerResources(...)` into isolated `plugin:<pluginId>` namespace (`plugins/*/src/locales/*.json` auto-synced/checked by `i18n:sync` & `i18n:check`) | `CommandProvider`, `QuickPanel`, `i18next` |
| Session state, host UI actions, oRPC client, events, persist Cache, i18n | Renderer (component render) | React hooks: `useSessionContext`, `useHostActions` (`toast`, `confirm`, `openExternal`, `submitAgentTurn`, `rightPanel`), `usePluginRpcClient`, `usePluginEvent`, `usePersistCache`, `usePluginTranslation` | Host `PluginUiHostProvider` |

**Two-tier Settings slots (`Settings > Plugins`)**:

- Reuses [SettingsPage.tsx](../../../../src/renderer/pages/settings/SettingsPage.tsx)'s secondary submenu pattern (`/settings/plugins/$pluginId`, indexed by `settingsSearch`).
- Supports declarative `settingsSchema` forms (for simple config fields) and custom `settingsPage` slot components (which may embed host-rendered schema blocks):
  - **VCS settings (`plugins/vcs`)**: Git executable override (system PATH / Windows MinGit / custom path), default worktree root and branch naming template, Per-Turn snapshot toggle and size/timeout guard, plugin enable/disable.
  - **Code Hosting settings (`plugins/code-hosting`)**: CLI (`gh`) detection status, interactive OAuth Device Flow login/logout, PAT management, GitHub Enterprise host list, PR polling interval, default merge method (`merge` / `squash` / `rebase`), plugin enable/disable.

### 3. Data model (generic host plugin persistence + Cache for disposable state)

Following Cherry's Data System rule and the generic plugin persistence architecture ([2026-12-03-plugin-persistence.md](../architecture/2026-12-03-plugin-persistence.md)), `plugins/vcs` and `plugins/code-hosting` introduce **zero per-plugin SQLite tables or migrations**. Both first-party plugins dogfood the exact same `ctx.storage` (`plugin_kv`, `plugin_entity_state`) and `ctx.secrets` (`plugin_secret`) handles available to third-party plugins, and every repository-scoped key includes **`repoKey`** (derived from canonical `repoCommonDir` / project root) so a future migration from 1 Workspace = 1 directory to 1 Workspace = N Projects requires zero schema changes.

| Store | Storage tier & key | Business semantics |
| --- | --- | --- |
| Worktree & target-branch state | **`agent_workspace_environment.provisioner_state_json`** (host row) & **`ctx.storage.entity`** (`plugin_entity_state` on `'session'`, `namespace: 'worktree'`, `key: repoKey`, plus optional `'workspace_environment'` annotations) | Managed worktree provisioning/identity state (`repoRoot`, `commonDir`, `branch`, `baseRef`, `branchCreatedByCherry`, `managedRoot`) lives on the host `agent_workspace_environment.provisioner_state_json` column (written atomically with environment creation, surviving `Clear Data`, and cleared when `released_at` is set); optional environment annotations use `PluginEntityWriteIntent` (`'created-environment'`); user-selected `targetBranch` overrides and non-worktree Git bindings live on session-scoped `ctx.storage.entity` and cascade-purge on permanent session deletion. |
| Code-hosting account metadata & token | **`ctx.storage.kv`** (`plugin_kv`, key `account:<providerId>:<host>`) + **`ctx.secrets`** (`plugin_secret`, key `token:<providerId>:<host>`) | Irreplaceable login metadata (`{ authSource: 'gh-cli' | 'oauth-device' | 'pat', login, avatarUrl }`) in `plugin_kv` and isolated OAuth/PAT tokens in Main-only `plugin_secret` (same unified SQLite credential convention without per-table `safeStorage`). In `gh-cli` mode, tokens are read on demand via `gh auth token` and not stored. Raw tokens never leave Main or appear in logs. |
| `TurnVcsSnapshot` | **Main Persist `Cache`** (LRU-bounded, no SQLite table); keyed by `(sessionId, repoKey, assistantMessageId)` | Disposable & GC-bound auxiliary state: `{ beforeTreeOid, afterTreeOid, headOidBefore, headOidAfter, status, capturedAt }`. Because unreferenced Git loose tree objects are already pruned by `git gc`, storing OIDs in Main persist cache survives restarts while avoiding unnecessary SQLite tables; missing/GC'd OIDs gracefully render as "Snapshot expired". |
| `ChangeReviewState` | **Renderer/Main Persist `Cache`** (`usePersistCache`, LRU-bounded, no SQLite table); keyed by `(sessionId, repoKey, scopeKey, filePath)` | Disposable UI review progress: `{ reviewedFingerprint, reviewedAt }`. Survives reloads without SQLite schema/migration overhead; fingerprint mismatch on later edits automatically resets reviewed status. |
| PR / CI / Timeline projections | **Memory `Cache`** (no SQLite table); keyed by `(repoRef, headBranch)` | Remote source-of-truth projections cached in Main; refreshed on demand or while the PR panel is visible. |

#### Built-in plugin lifecycle (`Enable`, `Disable`, `Clear Cache`, `Sign Out`)

As first-party built-in domain plugins, `plugins/vcs` and `plugins/code-hosting` support **Enable / Disable**, **Clear Cache**, and explicit domain actions (**Sign Out**, **Remove Worktree**), and do **not** expose Uninstall (general third-party Uninstall semantics live in [module boundaries](../architecture/2026-12-02-plugin-module-boundaries.md)):

- **Disabling `plugins/vcs`**: immediately disposes its `DisposableStore` (removing its `agentDiffSourcePoint` diff scopes, header/file actions, and subscriptions, plus the session header branch pill, sidebar worktree badge, the `worktree` provisioner, `plugin.builtin.vcs.*` UI Context Keys, `agent.turn.*` snapshot hooks, `agent.context.provide`, and `vcsProviderToken` provider, while leaving the host-owned `Changes` panel and built-in non-VCS turn/tool diffs fully functional), while **preserving** the user's Git repositories, worktree directories on disk, and `agent_workspace_environment` / `plugin_entity_state` worktree bindings so re-enabling restores state seamlessly.
- **Disabling `plugins/code-hosting`**: immediately disposes the `PR` right panel, stops background PR/CI polling, removes `plugin.builtin.code-hosting.*` Context Keys, PR prompt context injection, and `codeHostingProviderToken` provider, while **preserving** `plugin_kv` account metadata and `plugin_secret` tokens (explicit **Sign Out** deletes credentials for that host).
- **Clear Cache**: clears disposable `TurnVcsSnapshot`, `ChangeReviewState`, and PR/CI/timeline caches without touching user worktrees, `plugin_entity_state`, `plugin_kv`, or `plugin_secret`.

### 4. Business logic: Git Worktree and Target Branch

1. **Session creation and true workspace binding**:
   - A Session in a Git repository workspace runs on the **Current Checkout** by default; `plugins/vcs` registers a `worktree` provisioner ([workspace environments](../architecture/2026-12-03-plugin-derived-workspaces.md)) that the host offers as **New Git Worktree**, with branch options collected through `agentWorkspaceProvisionerOptionsSlot`.
   - For **New Git Worktree**: the provisioner resolves default `targetBranch` in order (`origin/HEAD` -> `main` / `master` -> current branch), suggests a new branch name (handling name collisions cleanly), and creates the worktree under `ctx.paths.home/worktrees/<repoHash>/<slug>` (falling back to `ctx.paths.data/worktrees` only when `ctx.paths.home` is absent, or a user-selected directory). The host registers that path as an `agent_workspace_environment` row under the repository workspace and commits it, the Session (`workspace_id` on the repository workspace and `environment_id` on the environment), the opaque provisioner state (`provisioner_state_json` holding `repoRoot`, `commonDir`, `branch`, `baseRef`, `branchCreatedByCherry`, `managedRoot`), and any optional plugin `entityWrites` (`'created-environment'`) in one SQLite transaction, calling the provisioner's `rollback` if the commit fails or the user cancels.
   - Every Agent runtime (Pi Durable, Claude Code, Codex, ACP), file tree, `Changes` panel, and `PR` panel operates directly on that bound worktree directory.
2. **Target Branch management**:
   - Displayed as an editable pill in the session header (`agent.session.header`) and `Changes`/`PR` panels (e.g., `feat/auth -> main`).
   - Managed worktree provisioning/identity state (`repoRoot`, `commonDir`, `branch`, `baseRef`, `branchCreatedByCherry`, `managedRoot`) lives on `agent_workspace_environment.provisioner_state_json` (surviving `Clear Data` and preserving the creation-time validated root for release), whereas user-selected `targetBranch` overrides (for both worktree and non-worktree Git sessions) and non-worktree Git bindings persist to session-scoped `ctx.storage.entity` (`entityType: 'session'`, `namespace: 'worktree'`) and immediately update `vs <targetBranch>` diffs, commit list range, PR matching, and `Create PR` base branch.
3. **Health checks, prompt context, and safe cleanup**:
   - Validate repository identity via `git rev-parse --git-common-dir` and `--show-toplevel` on session activation and before turns; support detached HEAD explicitly without treating it as an error.
   - Inject concise branch, `targetBranch`, worktree path, and conflict status via `agent.context.provide` before each turn. If a worktree directory was deleted or corrupted externally, mark status `missing`/`invalid` and inject an unavailability warning blocking silent fallback to the primary checkout.
   - Trashing a session **never** deletes a worktree directory. Releasing a managed workspace environment (via the permanent-delete dialog, or via the host's bulk-purge sweep strictly for unreferenced, risk-free environments) goes through the provisioner's `release` and removes only the local worktree (never remote branches): a worktree following standard Git clean semantics (`dirtyCount === 0` via `git status --porcelain=v1 -z --untracked-files=all`, meaning zero tracked edits or non-ignored untracked files; `.gitignore`'d files are non-blocking during bulk-purge sweep, matching non-forced `git worktree remove` semantics) and zero unpushed commits (`ahead === 0` — i.e., pushed to upstream/remote or merged) is risk-free for bulk-purge sweep, while any dirty working tree or unpushed commit (`ahead > 0`) is reported as a risk, stays unreleased on disk during bulk purges, and requires explicit confirmation (`--force` only on confirmed override) before `git worktree remove`. Users who want to keep `.gitignore`'d files (such as local drafts or `.env.local`) should choose **Keep Files** or keep them outside disposable worktrees.

### 5. Business logic: Per-turn snapshots and VCS contributions to the `Changes` panel

1. **Shadow-index per-turn snapshots**:
   - Via `agent.turn.before`, `plugins/git` captures `beforeTreeOid` and `headOidBefore`; via `agent.turn.after`, it captures `afterTreeOid` and `headOidAfter` and broadcasts updated status.
   - Capture uses a temporary `GIT_INDEX_FILE` under `application.getPath('feature.vcs.temp')`: `git read-tree HEAD` (when `HEAD` exists) -> `git add -A` (respecting `.gitignore`) -> `git write-tree`, then deletes the temp index file. It never mutates the user's real `.git/index`, reflog, or commits, and works identically across Pi Durable, Claude Code, Codex, ACP, and shell commands. Even if the Agent commits mid-turn (`HEAD` moves), `git diff beforeTreeOid afterTreeOid` still captures the exact net file changes of that turn.
   - Guardrails: enforce file-count and time limits (e.g., `timeoutMs: 3000`, bounded untracked count); on exceed or failure, record `skipped-large` or `failed` without blocking or failing the Agent turn.
2. **Filter scopes**:
   - `Unstaged`: working tree vs index (including untracked files).
   - `Staged`: index vs `HEAD`.
   - `All Working`: working tree + index vs `HEAD` (including untracked files).
   - `vs <targetBranch>`: three-dot diff from `git merge-base <targetBranch> HEAD` to current working state, isolating only branch changes without noise from unrelated commits on `targetBranch`.
   - `Commit`: selector over commits in `merge-base(targetBranch, HEAD)..HEAD`; selecting one shows that commit's diff.
   - `Per Turn`: reverse-chronological selector over cached `TurnVcsSnapshot` entries (turn index, prompt excerpt, file count, skipped/expired status); selecting one verifies `git cat-file -e` and diffs `beforeTreeOid..afterTreeOid` (or shows "Snapshot expired" if Git GC pruned the loose objects).
3. **Browsing, Reviewed quick button, and Git actions**:
   - **View modes**: host `Changes` panel renders the compacted **File Tree** (single-child directory compaction, e.g. `src/main/services`) and path filter using the `+add/-del` summaries supplied by `plugins/vcs`.
   - **Reviewed workflow**: every file row and diff header exposes a one-click **Reviewed** button. Progress displays as `X/Y reviewed`, paired with a **Hide reviewed** filter and **Mark Reviewed & Next** navigation in the diff viewer. When a file's diff fingerprint changes in a subsequent turn or edit, reviewed state resets automatically and surfaces a "Modified since reviewed" badge.
   - **Diff viewer**: `plugins/vcs` supplies diff scopes, file summaries, patches, optional full contents, and Git actions through `agentDiffSourcePoint`; clicking any file renders inside the host-owned `DiffReviewPanel.tsx` / `StyledDiffView.tsx` adapter (see [host diff surface](../architecture/2026-12-15-host-diff-surface.md)) and shared Pierre worker pool with zero direct `@pierre/diffs` imports in `plugins/vcs`.
   - **Mutating Git actions**: per-file and batch **Stage**, **Unstage**, **Discard** (with confirmation, explicitly warning when deleting untracked files), and inline **Commit** (message input, `Amend` toggle, and one-click "Stage all & Commit" when index is empty).

### 6. Business logic: GitHub authentication and `PR` right panel

1. **Dual-track GitHub authentication (per host, default `github.com`, extensible to GHE)**:
   - Resolution order: stored account in `ctx.storage.kv` + `ctx.secrets` (`oauth-device` / `pat` / explicit `gh-cli`) -> auto-probe local `gh auth status --hostname <host>` for zero-config sign-in.
   - **Device Flow (RFC 8628)**: calls `/login/device/code` and polls `/login/oauth/access_token` via Electron `net.fetch`, showing `user_code` + copy + open browser in both the PR panel and `Settings > Plugins > GitHub`.
   - **Error states**: expired token, HTTP 401, or missing scopes (`repo` / `workflow` / `read:org`) surface an explicit re-authenticate / switch-auth banner instead of failing silently.
2. **PR discovery, creation, and optional prompt context**:
   - Matches the workspace remote (`origin` / `upstream`) to `{ host, owner, repo }`, then queries open PRs for `headBranch` (supporting fork `owner:branch`), falling back to the latest merged/closed PR for reference.
   - When an open PR is linked, `plugins/github` can inject a concise PR summary (`PR #num`, `baseBranch`, CI rollup) via `agent.context.provide`.
   - When no open PR exists: displays current branch, editable `targetBranch`, ahead/behind counts, and quick **Commit**, **Push**, and **Create PR** (title, body, Draft toggle, base = `targetBranch`).
3. **PR operations and sub-views**:
   - **Header & sync bar**: PR `#number`, title, state/draft badge, `head -> targetBranch`, open-in-browser link, refresh, **Commit**, **Push** (auto `-u` when no upstream; never silently force-pushes; prompts before `--force-with-lease` if diverged), **Pull**, **Resolve Conflict**, **Review** (`Approve` / `Request Changes` / `Comment`, handling self-approval rejection gracefully), and **Merge** (respects repository allowed methods `merge` / `squash` / `rebase`, optional delete branch, disabled with concrete reason when `DRAFT`, `CONFLICTING`, or `BLOCKED` by required checks/reviews).
   - **Checks (CI) tab**: aggregates Check Runs and Commit Statuses (`queued` / `in_progress` / `passed` / `failed` / `skipped`), shows duration and expandable trimmed job logs (plus external full-log link), and provides an **Autofix** button on failing checks.
   - **Review tab**: groups review threads by file with diff hunk context, supports inline reply, `Resolve` / `Unresolve`, and **Address with Agent** per thread (or batch unresolved threads).
   - **Timeline tab**: chronological stream of commits, comments, review decisions, force-pushes, and state changes, with a comment composer.
4. **Agent handoff (`Autofix`, `Resolve Conflict`, `Address with Agent`)**:
   - All three actions build a bounded structured prompt (failing check names + trimmed tail logs; conflicting files + `targetBranch` sync/merge instructions; or review thread file/line/body) and dispatch a normal turn into the active Agent session via `useHostActions().submitAgentTurn(...)` (bridged to Cherry's standard runtime admission). They never bypass tool approval or mutate files silently outside an Agent turn.
   - Non-Git workspaces or non-GitHub remotes degrade cleanly (empty/unsupported state, zero background polling).

### 7. Draft domain contracts (`@cherrystudio/plugin-vcs/contract` & `@cherrystudio/plugin-code-hosting/contract`)

Domain provider SPIs live in each domain plugin's pure `./contract` subpath rather than `packages/plugin-sdk`, registered and queried through `@cherrystudio/plugin-sdk/server`'s generic `defineProvider<T>(id)` token:

```typescript
// plugins/vcs/src/contract/index.ts
export const vcsProviderToken = defineProvider<VcsProvider>('vcs')
// plugins/code-hosting/src/contract/index.ts
export const codeHostingProviderToken = defineProvider<CodeHostingProvider>('code-hosting')
```

```typescript
export type VcsDiffScope =
  | { readonly kind: 'working' }
  | { readonly kind: 'staged' }
  | { readonly kind: 'unstaged' }
  | { readonly kind: 'target'; readonly targetBranch: string }
  | { readonly kind: 'commit'; readonly sha: string }
  | { readonly kind: 'turn'; readonly assistantMessageId: string; readonly beforeTreeOid: string; readonly afterTreeOid: string }

export interface VcsProvider {
  readonly id: string
  readonly name: string
  detectRepository(cwd: string, opts?: CallOptions): Promise<VcsRepository | null>
  getStatus(cwd: string, opts?: CallOptions): Promise<VcsStatus>
  listBranches(cwd: string, opts?: CallOptions): Promise<readonly VcsBranch[]>
  resolveTargetBranch(cwd: string, opts?: CallOptions): Promise<string | null>
  checkoutBranch(cwd: string, input: { branch: string; create?: boolean; baseRef?: string }, opts?: CallOptions): Promise<void>
  listCommits(cwd: string, input: { baseRef?: string; limit?: number }, opts?: CallOptions): Promise<readonly VcsCommit[]>
  getDiffSummary(cwd: string, scope: VcsDiffScope, opts?: CallOptions): Promise<readonly VcsChangedFile[]>
  getFileDiff(cwd: string, scope: VcsDiffScope, filePath: string, opts?: CallOptions): Promise<VcsFileDiff>
  stage(cwd: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  unstage(cwd: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  discard(cwd: string, paths: readonly string[], opts?: CallOptions): Promise<void>
  commit(cwd: string, input: { message: string; amend?: boolean }, opts?: CallOptions): Promise<{ sha: string }>
  push(cwd: string, input?: { remote?: string; branch?: string; setUpstream?: boolean; forceWithLease?: boolean }, opts?: CallOptions): Promise<void>
  pull(cwd: string, input?: { rebase?: boolean }, opts?: CallOptions): Promise<void>
  fetch(cwd: string, opts?: CallOptions): Promise<void>
  listConflicts(cwd: string, opts?: CallOptions): Promise<readonly VcsConflictFile[]>
  worktree: {
    list(repoRoot: string, opts?: CallOptions): Promise<readonly VcsWorktreeInfo[]>
    create(repoRoot: string, input: { branch: string; baseRef: string; path: string; createBranch: boolean }, opts?: CallOptions): Promise<VcsWorktreeInfo>
    remove(repoRoot: string, worktreePath: string, input?: { force?: boolean }, opts?: CallOptions): Promise<void>
  }
  captureTreeSnapshot(cwd: string, input: { maxFiles: number; timeoutMs: number }, opts?: CallOptions): Promise<{ treeOid: string; headOid: string | null }>
}

export interface CodeHostingProvider {
  readonly id: string
  readonly name: string
  matchRemote(remoteUrl: string): CodeHostingRepoRef | null
  auth: {
    getStatus(host: string, opts?: CallOptions): Promise<CodeHostingAuthStatus>
    beginDeviceFlow(host: string, opts?: CallOptions): Promise<DeviceFlowChallenge>
    pollDeviceFlow(host: string, deviceCode: string, opts?: CallOptions): Promise<CodeHostingAuthStatus>
    signInWithToken(host: string, token: string, opts?: CallOptions): Promise<CodeHostingAuthStatus>
    useCliAuth(host: string, opts?: CallOptions): Promise<CodeHostingAuthStatus>
    signOut(host: string, opts?: CallOptions): Promise<void>
  }
  findPullRequest(repo: CodeHostingRepoRef, input: { headBranch: string; baseBranch?: string }, opts?: CallOptions): Promise<PullRequestSummary | null>
  createPullRequest(repo: CodeHostingRepoRef, input: CreatePullRequestInput, opts?: CallOptions): Promise<PullRequestSummary>
  getPullRequest(ref: PullRequestRef, opts?: CallOptions): Promise<PullRequestDetails>
  getChecks(ref: PullRequestRef, opts?: CallOptions): Promise<readonly PullRequestCheck[]>
  getCheckLog(ref: PullRequestRef, checkId: string, opts?: CallOptions): Promise<{ text: string; truncated: boolean }>
  listReviewThreads(ref: PullRequestRef, opts?: CallOptions): Promise<readonly PullRequestReviewThread[]>
  submitReview(ref: PullRequestRef, input: SubmitReviewInput, opts?: CallOptions): Promise<void>
  replyToReviewThread(ref: PullRequestRef, threadId: string, body: string, opts?: CallOptions): Promise<void>
  resolveReviewThread(ref: PullRequestRef, threadId: string, resolved: boolean, opts?: CallOptions): Promise<void>
  getTimeline(ref: PullRequestRef, opts?: CallOptions): Promise<readonly PullRequestTimelineItem[]>
  mergePullRequest(ref: PullRequestRef, input: MergePullRequestInput, opts?: CallOptions): Promise<void>
}
```

### 8. Module isolation: compile-time, Oxlint, and boundary tests

To keep `packages/plugin-sdk`, `plugins/vcs`, `plugins/code-hosting`, and Cherry's host code cleanly isolated:

- **Compile-time & type-system boundaries**:
  - Standalone `tsconfig` files in `packages/plugin-sdk`, `plugins/vcs`, and `plugins/code-hosting` with zero host path aliases (`@main/*`, `@renderer/*`, `@data/*`, `@application`, `@logger`, `@shared/*`) and split runtime libs (`contract`/`shared` = ES2022 only; `server` = Node without DOM/JSX; `ui` = DOM + JSX without Node); sealed `package.json` `exports` (`./contract`, `./shared`, `./server`, `./ui`).
  - Discriminated unions (`VcsHead` separating `branch` vs `detached`, `TurnVcsSnapshot` separating `captured` vs `skipped-*`/`failed`, `CodeHostingAuthStatus` with vendor-neutral `'cli'` source and no `token` field on UI DTOs), restrained domain type distinctions (keeping host `string` IDs unbranded until existing `MiniAppId`/`RuntimeId` brands are unified, while distinguishing confusable values like `TreeOid` vs `CommitSha`), open `PluginErrorCode` aligned with [IpcError](../../../../src/shared/ipc/errors/IpcError.ts), minimal host-verified `CallContext`, unified domain-owned typed Tokens (`define*Hook`, `defineSlot`, `defineProvider` + `ctx.getProviders(token)`), separated `ServerPluginContext` / boot-time `UiPluginContext` / render-time React hooks, `@orpc/contract` routers + `@standard-schema/spec` validation (zero Zod in Renderer), and host-owned `DisposableStore` cleanup.
- **Oxlint `overrides` in [oxlint.config.mts](../../../../oxlint.config.mts) (`oxlint --deny-warnings`)**:
  - `plugins/**/*.{ts,tsx}`: ban host aliases, `electron`, `better-sqlite3`, `drizzle-orm/**`, relative imports into `src/{main,renderer,shared,preload}/**`, `window.api`, and `window.electron`.
  - `plugins/*/**/*.{ts,tsx}`: ban cross-plugin implementation imports (`@cherrystudio/plugin-*` root/`./server`/`./ui`/`./shared` and relative `plugins/` escapes), permitting **only** pure-contract `@cherrystudio/plugin-*/contract` imports.
  - `plugins/*/src/{contract,shared,server,ui}/**` & `packages/plugin-sdk/src/**`: enforce strict cross-runtime bans, ban `child_process` `exec`/`execSync` in `plugins/*/src/server/**` (requiring `execFile` argument arrays), and apply Cherry's renderer UI rules to `plugins/*/src/ui/**`.
  - `src/main/**` & `src/renderer/**` (excluding only `src/main/services/plugins/registerBuiltinPlugins.ts` and `src/renderer/services/plugins/registerBuiltinUiPlugins.ts`): ban `@cherrystudio/plugin-*`, `(?:^|\.\./)plugins/`, and deep `@cherrystudio/plugin-sdk/{src,dist}/**` imports so `AgentRightPane.tsx`, `SettingsPage.tsx`, and host services can never import concrete plugins directly.
- **Boundary & leak-guard tests**: add `tests/boundary/dependencies.test.ts` (matching [agent-behavior boundary tests](../../../../packages/agent-behavior/tests/boundary/dependencies.test.ts)) for `packages/plugin-sdk`, `plugins/vcs`, and `plugins/code-hosting` checking sealed `exports`, allowlisted runtime `dependencies`, lockfile parity, zero runtime imports in `./contract`, and the Second-Plugin Test (zero concrete plugin or domain-specific leaks inside `packages/plugin-sdk` and host plumbing).

### 9. Vertical delivery plan (stacked PRs)

| Layer | Scope | Verification boundary |
| --- | --- | --- |
| PR 0 (Spec) | Bilingual Specs (`2026-12-02-plugin-module-boundaries`, `2026-12-03-plugin-persistence`, and `2026-12-03-git-github-plugins`) | `pnpm docs:check` and semantic review |
| PR 1 | Zero-runtime `packages/protocol`, pure host `packages/plugin-sdk` (`.`, `./server`, `./ui`, `./ui/agent`; open `PluginErrorCode`, `define*Hook`, `defineSlot`, `defineProvider` + `ctx.getProviders`, `defineServerPlugin`, `defineUiPlugin`, `DisposableStore`), oRPC `IpcApiLink` / `RPCHandler` over `plugin.rpc.*`/`plugin.event`, `RightPanel` slot bridge, `Settings > Plugins` route/slot, auto-scoped `CommandContextKeyProvider` & `plugin:<id>` i18n bridges, `PluginRegistryService`, `"plugins/*"` workspace wiring, `oxlint.config.mts` isolation overrides (allowing `./contract` only), and boundary + leak-guard tests | Package unit & boundary tests + `oxlint --deny-warnings` + `AgentRightPane` & `SettingsPage` regression tests |
| PR 2 | Generic host plugin persistence ([2026-12-03-plugin-persistence.md](../architecture/2026-12-03-plugin-persistence.md)): `@cherrystudio/protocol/domain/entity` (`EntityType`), `PluginStorageHandle`/`PluginSecretsHandle`/`PluginEntityWriteIntent` in `@cherrystudio/plugin-sdk/server`, 3 generic SQLite tables (`plugin_kv`, `plugin_entity_state`, `plugin_secret`), `PluginStorageService` (atomic `batch` + optimistic `revision` CAS + `remapEntityTx` + `applyEntityWriteIntentsTx`), `plugin.clear_data` IPC, and same-transaction cascade purge across all permanent entity deletes | `pnpm db:migrations:check`, `setupTestDatabase()` storage/cascade tests, and `PluginRegistryService` isolation/anti-zombie tests |
| PR 3 | `plugins/vcs` (`./contract` `VcsProvider` + `vcsProviderToken`, `./server` built-in Git adapter + worktree/turn-snapshot hooks + `agent.context.provide` + oRPC router), worktree binding via `ctx.storage.entity` + `PluginEntityWriteIntent`, Main persist-cache per-turn snapshots, `plugins/vcs` Worktree + Target Branch UI + VCS settings page | Real `git init` fixture tests, `setupTestDatabase()` persistence tests, Electron worktree test |
| PR 4 | `plugins/vcs` `ui/` `agentDiffSourcePoint` contribution to the host `Changes` panel (unstaged / staged / working / vs target / commit / per-turn scopes, fingerprint-invalidated Reviewed toggle in persist `Cache`, stage/unstage/discard/commit header/file actions, zero direct `@pierre/diffs` imports) | Renderer contract tests + live Electron diff/review walkthrough |
| PR 5 | `plugins/code-hosting` (`./contract` `CodeHostingProvider` + `codeHostingProviderToken`, `./server` built-in GitHub adapter + PR prompt context + oRPC router querying `vcsProviderToken`), dual auth (`gh` CLI + RFC 8628 Device Flow + PAT in `ctx.storage.kv` + `ctx.secrets`), GitHub REST/GraphQL client, Code Hosting settings page | Mock-HTTP, database, and token-redaction tests + live `gh`/OAuth verification |
| PR 6 | `plugins/code-hosting` `ui/` `PR` right panel (CI checks/logs + Autofix, PR review/approve/reply/resolve, merge, commit/push/pull via `vcsProviderToken`, Resolve Conflict, timeline, Create PR) | Renderer contract tests + live Electron PR workflow verification |

## Alternatives considered

- **Keep `VcsProvider` and `CodeHostingProvider` inside `packages/plugin-sdk` plus host `VcsService` / `CodeHostingService`**: rejected because host code does not call VCS or code-hosting directly; placing domain SPIs inside the platform SDK would bloat `packages/plugin-sdk` for every future plugin domain. Moving SPIs into domain plugin `./contract` subpaths keeps `packages/plugin-sdk` strictly host-owned.
- **Split into 4 packages (`plugins/vcs` + `plugins/git`, `plugins/code-hosting` + `plugins/github`) upfront**: rejected for v1 because each domain ships with one built-in backend today, and 4 packages would add boilerplate and confusing multi-toggle plugin dependencies in `Settings > Plugins`; shipping `plugins/vcs` and `plugins/code-hosting` with built-in adapters while exporting open `ProviderToken`s preserves full extensibility for future `plugins/jj` or `plugins/gitlab`.

- **Implement Git and GitHub directly inside `src/renderer/features/` or `AgentRightPane.tsx`**: rejected because `AgentRightPane.tsx` is already nearly 2,000 lines and putting code inside `src/renderer/` lets it import internal renderer modules instead of validating real plugin isolation.
- **Create a separate `packages/ui-slots` package combining Command, Menu, QuickPanel, and Slots**: rejected as a kitchen-sink package; Command, Menu, and QuickPanel already have clean owners in `src/renderer/`, and the four-part client plugin contract fits naturally in `@cherrystudio/plugin-sdk/ui`.
- **Keep Git Worktree as a passive indicator without binding session `workspaceId` (as in [2026-11-13-session-worktree-indicator.md](2026-11-13-session-worktree-indicator.md))**: rejected for Cherry-managed worktrees because leaving native runtime cwd and file tree on the primary checkout causes split-brain edits.
- **Track per-turn changes only from Agent file-edit tool calls**: rejected because shell commands and external CLI runtimes modify files outside Cherry's file tools; temporary `GIT_INDEX_FILE` + `git write-tree` captures ground truth across all runtimes without touching user Git state.
- **Store `TurnVcsSnapshot` and `ChangeReviewState` in SQLite tables**: rejected as over-engineering because unreferenced Git loose tree objects are already GC-bounded and UI file-reviewed checkboxes are disposable progress state; storing both in Cherry's persist `Cache` preserves restart continuity with zero extra SQLite tables or migrations.
- **Route GitHub OAuth through `OAuthRuntimeService` or store tokens in `safeStorage`**: rejected because [OAuthRuntimeService](../../../../src/main/services/oauth/runtime/README.md) is coupled to AI `user_provider` PKCE loopback flows, and Cherry currently stores credentials uniformly in Main-process SQLite `authConfig` (deferring unified encryption to a dedicated encryption layer).
- **Add direct plugin-to-plugin communication, GitHub Skill/MCP bundling, or external plugin install/uninstall in v1**: deferred so v1 delivers end-to-end internal Git/GitHub workflows cleanly without premature complexity.

## Acceptance criteria

Verification owners below are module responsibilities, not assigned people. All criteria are pending until implementation PRs land.

- AC1 — `packages/plugin-sdk` stays strictly host-owned (`.`, `./server`, `./server/session`, `./server/agent`, `./ui`, `./ui/agent`; open `PluginErrorCode`, `define*Hook`, `defineSlot`, `defineProvider` + `ctx.getProviders`, `defineServerPlugin`, `defineUiPlugin`, and host-bridged `/ui` slots/hooks); `plugins/vcs` and `plugins/code-hosting` own their `./contract` SPIs (`VcsProvider`, `CodeHostingProvider`), live under `plugins/*` with standalone `tsconfig`, sealed `exports`, `oxlint.config.mts` boundary enforcement (zero host/deep imports, cross-plugin imports restricted strictly to `@cherrystudio/plugin-*/contract`, no `exec`/`execSync`, only the two bootstrap allowlist files importing concrete plugins), and boundary + Second-Plugin leak-guard tests, communicating solely via the oRPC-backed `plugin.rpc.*`/`plugin.event` funnel with zero Zod runtime in Renderer (verification: unit, oxlint, boundary, and renderer tests; owner: plugin host and UI SDK)
- AC2 — Starting an Agent session in a new or existing managed Git worktree environment validates repository identity canonically, binds the session's execution directory to the `agent_workspace_environment` worktree root while keeping `workspace_id` on the repository workspace, persists managed worktree provisioning/identity state (`repoRoot`, `commonDir`, `branch`, `baseRef`, `branchCreatedByCherry`, `managedRoot`) on `agent_workspace_environment.provisioner_state_json` (surviving `plugin.clear_data`) and user-selected `targetBranch` overrides and non-worktree Git bindings on session-scoped `ctx.storage.entity` (`(sessionId, repoKey)`), handles detached HEAD and external deletion explicitly, and never deletes worktrees when trashing a session (externally created linked worktrees opened as folders run as ordinary `type: 'user'` workspaces via Current Checkout while still validating repo identity canonically) (verification: real Git fixture, database migration, and Electron tests; owner: VCS service and workspace)
- AC3 — Starting and finishing an Agent turn captures `beforeTreeOid` and `afterTreeOid` per `(sessionId, assistantMessageId, repoKey)` in Main persist `Cache` via `agent.turn.before`/`after` and a temporary `GIT_INDEX_FILE` without mutating `.git/index`, reflog, or commits (including across mid-turn commits), degrading to `skipped-large` or `failed` on timeout/oversize without blocking the turn (verification: real Git fixture and runtime hook tests; owner: VCS turn snapshot)
- AC4 — `plugins/vcs` exposes `unstaged`, `staged`, `all working`, `vs targetBranch` (merge-base three-dot), individual `commit`, and `per turn` diff scopes and actions through `agentDiffSourcePoint` (zero direct `@pierre/diffs` imports), rendering inside the host `Changes` panel with accurate file filtering and diff display (verification: renderer and Electron tests; owner: VCS diff source and host Changes panel)
- AC5 — Toggling the quick **Reviewed** button persists state in persist `Cache` per `(sessionId, repoKey, scopeKey, filePath)` keyed by diff fingerprint, updates reviewed counts and "Hide reviewed" / "Mark Reviewed & Next", and automatically invalidates reviewed status when the file changes again (verification: unit and renderer tests; owner: Changes panel)
- AC6 — Stage, unstage, discard, commit, push (with `-u` and explicit confirmation before `--force-with-lease`), pull, and target-branch switching execute via `VcsProvider` argument arrays (system Git or Windows MinGit fallback), refresh `Changes` and `PR` state, and surface conflicts cleanly (verification: real Git fixture tests on macOS/Windows/Linux CI; owner: Git provider)
- AC7 — GitHub `CodeHostingProvider` authenticates via auto-detected `gh` CLI login, RFC 8628 GitHub OAuth Device Flow, or PAT fallback, persists account metadata in `ctx.storage.kv` and credentials in Main-only `ctx.secrets` without `safeStorage`, and never leaks raw tokens to renderer state, diagnostics, or logs (verification: main unit, database, and redaction tests; owner: CodeHosting auth)
- AC8 — The `PR` right panel detects or creates the PR for the session's branch and `targetBranch`, displays CI checks and trimmed logs, review threads, and chronological timeline, and supports approve/request-changes/comment, inline reply/resolve, merge/squash/rebase (disabled with reason when blocked/conflicted), and commit/push/pull (verification: mocked HTTP contract tests and Electron walkthrough; owner: GitHub provider and PR panel)
- AC9 — Triggering **Autofix** on a failing CI check, **Resolve Conflict**, or **Address with Agent** on a review thread submits a bounded structured prompt into the active Agent session through normal runtime admission without bypassing tool approvals or mutating files silently (verification: main and Electron integration tests; owner: PR panel and Agent handoff)
- AC10 — Non-Git workspaces and non-GitHub remotes degrade cleanly with clear empty/unsupported states and zero background polling, and optional GitHub Skills/MCP remain unbundled unless explicitly added later (verification: renderer and unit tests; owner: UI slots and CodeHosting service)
- AC11 — `Settings > Plugins` (`/settings/plugins/$pluginId`, indexed by `settingsSearch`) renders Git and GitHub settings pages (declarative schema fields + interactive GitHub auth card), `agent.context.provide` injects branch/worktree/conflict status (and optional PR summary) into turn context, and UI Context Keys gate Git/GitHub commands in `CommandContextKeyProvider` (verification: unit, renderer, and Electron tests; owner: Settings slots and plugin context)

## Risks

- **Large repositories and unignored artifacts during per-turn snapshots**: running temporary-index `git add -A` in huge monorepos with unignored build folders can be slow or leave loose Git objects. Mitigate with strict `timeoutMs` and untracked file-count caps (`skipped-large` fallback), executing snapshots off the token-streaming hot path, and relying on standard Git GC.
- **GitHub OAuth Device Flow Client ID**: RFC 8628 Device Flow requires a registered GitHub OAuth App Client ID (no client secret). Until an official Client ID is configured in build settings, `gh` CLI auto-reuse and PAT work out of the box and Device Flow accepts a configurable Client ID.
- **GitHub API rate limits and large CI logs**: polling PR checks/timeline across multiple open tabs can burn quotas, and raw job logs can reach tens of megabytes. Poll only when the PR panel is active/visible, use conditional ETags plus manual refresh, and tail-truncate fetched logs before sending to the renderer or Autofix prompts.
- **Worktree lifecycle and disk hygiene**: creating many managed worktrees can accumulate disk space or break if deleted externally. Revalidate worktree health on session activation, provide explicit cleanup with dirty/unpushed checks, allow bulk-purge sweep only for unreferenced, clean worktrees (`dirtyCount === 0` under standard `git status --porcelain=v1 -z --untracked-files=all` semantics, treating `.gitignore`'d files as non-blocking unless kept via **Keep Files**, and `ahead === 0`, removing only the local worktree and never remote branches), and never auto-delete dirty or unpushed work.
- **Concurrent Git index locks**: concurrent user/Agent `git` commands and background refreshes can collide on `.git/index.lock`. Temporary `GIT_INDEX_FILE` for snapshots, `--no-optional-locks` on read queries, and per-`repoCommonDir` mutation queuing in `VcsService` minimize contention.
