# Agent Note: Git (`VcsProvider`) and GitHub (`CodeHostingProvider`) built-in plugins

Status: proposed

English | [中文](2026-12-03-git-github-plugins.zh.md)

## Problem

Cherry Studio's Agent workspace executes coding tasks across Pi Durable, Claude Code, Codex, and ACP runtimes, but lacks integrated version control, Git worktree workflows, per-turn change review, and GitHub Pull Request operations. Users must leave Cherry for terminals and browsers to inspect diffs by turn/stage/commit, track reviewed files, diagnose failing CI logs, resolve merge conflicts, review or merge PRs, and isolate tasks in feature worktrees against a target branch.

Putting all Git and GitHub logic directly into [AgentRightPane.tsx](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx) (already ~2,000 lines) would create tight vendor coupling. Because Git and GitHub are **internal built-in plugins** first, this Spec intentionally skips external package installation/uninstallation, public ABI stability guarantees, and direct plugin-to-plugin communication (owned or deferred in [module boundaries](../architecture/2026-12-02-plugin-module-boundaries.md)) and focuses squarely on **business logic, data semantics, Main/Renderer plugin boundaries, IPC transport, Context/Hooks, Settings slots, and edge cases**.

This proposal partially supersedes the passive-only worktree restriction in [session worktree indicator](2026-11-13-session-worktree-indicator.md) for Cherry-managed worktree sessions while retaining its canonical Git validation, detached-HEAD handling, external-invalidation detection, and non-destructive session trash guards. Optional GitHub Agent Skills or MCP servers remain decoupled and out of scope for v1.

## Proposal

### 1. Package layout, process boundaries, and IPC transport

First-party built-in plugins live in physically isolated workspace packages under `plugins/*` (added to `pnpm-workspace.yaml`, mirroring VS Code's `extensions/*`) with **zero `@main/*` or `@renderer/*` imports**. Do **not** create a separate kitchen-sink `packages/ui-slots` package; Command, Menu, and QuickPanel stay in their existing `src/renderer/` owners.

```text
packages/
  plugin-sdk/          # Single contract package: shared, /server, /server/vcs, /server/code-hosting, /ui

plugins/
  git/                 # @cherrystudio/plugin-git (exports: ./shared, ./server, ./ui)
    src/shared/        # Pure types & RPC contracts (no Node or React)
    src/server/        # Main entry: defineServerPlugin — Git VcsProvider, turn/session hooks, prompt context
    src/ui/            # Renderer entry: defineUiPlugin — Changes panel, Worktree/TargetBranch UI, Git settings
  github/              # @cherrystudio/plugin-github (exports: ./shared, ./server, ./ui)
    src/shared/        # Pure types & RPC contracts
    src/server/        # Main entry: defineServerPlugin — GitHub CodeHostingProvider, dual auth, PR prompt context
    src/ui/            # Renderer entry: defineUiPlugin — PR panel, GitHub auth/settings page
```

- **Main-process host services**:
  - `PluginRegistryService`: minimal built-in host registering `plugins/*` `server` entries (`VcsProvider`, `CodeHostingProvider`, lifecycle hooks, Agent context providers, and plugin RPC handlers).
  - `VcsService`: executes Git via `execFile` argument arrays (system `PATH` with Windows MinGit fallback via [bundledGit.ts](../../../../src/main/utils/bundledGit.ts), `--` path separators, `GIT_TERMINAL_PROMPT=0`, `--no-optional-locks` on read queries, per-`repoCommonDir` serialization on mutating commands), manages worktrees and cached per-turn snapshots, and exposes `vcs.*` `IpcApi` routes + status/snapshot events.
  - `CodeHostingService`: matches workspace remotes through registered `CodeHostingProvider` instances (`builtin.github`), manages GitHub auth (`gh` CLI auto-reuse, RFC 8628 Device Flow, PAT in unified SQLite `authConfig`), calls GitHub REST/GraphQL over Electron `net.fetch` (respecting `ProxyService`), caches remote PR/CI/timeline projections, and exposes `code_hosting.*` `IpcApi` routes.
- **IPC transport (zero new raw Electron channels, zero `src/preload/ipc.ts` edits)**:
  - **Host domain routes**: provider-agnostic `vcs.*` and `code_hosting.*` routes/events over [IpcApiService.ts](../../../../src/main/ipc/IpcApiService.ts) (wrapped into `@cherrystudio/plugin-sdk/ui` hooks by `PluginUiHostProvider`).
  - **Generic plugin RPC funnel (oRPC over `IpcApi`)**: `plugin.rpc.call`, `plugin.rpc.cancel`, and `plugin.event` over `IpcApi` back an oRPC `IpcApiLink` / `RPCHandler`, letting plugins define `@orpc/contract` routers (validated with `@standard-schema/spec`) in `shared/`, register implementations in `server/`, and call them from `ui/` via `import type` oRPC Proxy clients (`usePluginRpcClient` / `usePluginEvent`, zero Zod runtime in Renderer) without hand-rolling an RPC framework or editing core IPC tables per plugin.
  - **No plugin-to-plugin direct communication in v1**: `plugins/github` never imports `plugins/git`; when PR operations need branch/push/sync or status updates, they go strictly through host-provided `VcsService` (`vcs.*` / `vcs.status_changed`).

### 2. Frontend plugin contract (`@cherrystudio/plugin-sdk/ui`), Settings slots, Context, and Hooks

Because isolated `plugins/*` UI packages cannot import `@renderer/*`, a bare `SlotRegistry` is not enough. Capabilities split cleanly by **process** and **lifecycle phase**:

| Capability | Process & phase | Exposed shape | Cherry host bridge |
| --- | --- | --- | --- |
| `VcsProvider` / `CodeHostingProvider` | Main (boot setup) | `defineServerPlugin` `ctx.registerVcsProvider` / `registerCodeHostingProvider` | `PluginRegistryService`, `VcsService`, `CodeHostingService` |
| Turn & session hooks (`sessionBeforeCreateHook`, `sessionCreatedHook`, `agentTurnBeforeHook`, `agentTurnAfterHook`) | Main (boot setup) | Domain-owned typed Hook Tokens via `ctx.hooks.tap(token, fn)` (no monolithic global hook map) | [AgentSessionRuntimeService.ts](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts), `AgentSessionService` |
| Agent Prompt Context injection (`agentContextProviderHook`) | Main (boot setup) | Collector Hook Token via `ctx.hooks.tap(agentContextProviderHook, fn)` | `AgentChatContextProvider` (injects branch/target/worktree/conflict status + optional PR summary) |
| Multi-shape UI slots (`rightPanel`, `list`, `keyed`, `settingsPage`, `sessionCreateOption`) | Renderer (boot setup) | `defineUiPlugin` `ctx.slots.register*` (all wrapped in host `ErrorBoundary`) | [RightPanel.tsx](../../../../src/renderer/components/chat/panes/Shell/RightPanel.tsx), [SettingsPage.tsx](../../../../src/renderer/pages/settings/SettingsPage.tsx), `AgentChat` |
| UI Context Keys (`vcs.isGitRepo`, `vcs.isWorktree`, `vcs.hasChanges`, `vcs.hasConflicts`, `codeHosting.isSignedIn`, `codeHosting.hasPr`, `codeHosting.hasFailingChecks`) | Renderer (component render) | `usePluginContextKey(key, value)` stacked registration (auto-released on unmount/disable) | [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx) |
| Commands, QuickPanel entries & plugin i18n | Renderer (boot setup) | `ctx.commands.register(...)`, `ctx.i18n.registerLoaders(...)` / `registerResources(...)` into isolated `plugin:<pluginId>` namespace (`plugins/*/src/locales/*.json` auto-synced/checked by `i18n:sync` & `i18n:check`) | `CommandProvider`, `QuickPanel`, `i18next` |
| Session state, host UI actions, oRPC client, events, persist Cache, i18n | Renderer (component render) | React hooks: `useSessionContext`, `useHostActions` (`toast`, `confirm`, `openExternal`, `submitAgentTurn`, `rightPanel`), `usePluginRpcClient`, `usePluginEvent`, `usePersistCache`, `usePluginTranslation` | Host `PluginUiHostProvider` |

**Two-tier Settings slots (`Settings > Plugins`)**:

- Reuses [SettingsPage.tsx](../../../../src/renderer/pages/settings/SettingsPage.tsx)'s secondary submenu pattern (`/settings/plugins/$pluginId`, indexed by `settingsSearch`).
- Supports declarative `settingsSchema` forms (for simple config fields) and custom `settingsPage` slot components (which may embed host-rendered schema blocks):
  - **Git settings (`plugins/git`)**: Git executable override (system PATH / Windows MinGit / custom path), default worktree root and branch naming template, Per-Turn snapshot toggle and size/timeout guard, plugin enable/disable.
  - **GitHub settings (`plugins/github`)**: `gh` CLI detection status, interactive OAuth Device Flow login/logout, PAT management, GitHub Enterprise host list, PR polling interval, default merge method (`merge` / `squash` / `rebase`), plugin enable/disable.

### 3. Data model (2 SQLite tables + Cache for disposable state)

Following Cherry's Data System rule (SQLite only for irreplaceable business data; `Cache` for disposable or GC-bound auxiliary state), this feature introduces **only two** SQLite tables (`vcs_worktree_binding` and `code_hosting_account`). Both live in `src/main/data/db/schemas/` without adding Git/GitHub columns to `agent_session` or `agent_workspace`, and every repository-scoped key includes **`repoKey`** (derived from canonical `repoCommonDir` / project root) so a future migration from 1 Workspace = 1 directory to 1 Workspace = N Projects requires zero schema changes.

| Store | Storage tier & key | Business semantics |
| --- | --- | --- |
| `vcs_worktree_binding` | **SQLite** satellite table; unique `(sessionId, repoKey)`; FK `sessionId -> agent_session(id) ON DELETE CASCADE` | Irreplaceable session configuration: `workspaceId`, `providerId`, `repoCommonDir`, `primaryRoot`, `worktreePath`, `branchName`, `targetBranch`, `managedByCherry`, and health status (`healthy` / `missing` / `invalid`). |
| `code_hosting_account` | **SQLite** table; primary key `(providerId, host)` | Irreplaceable login configuration: `{ authSource: 'gh-cli' | 'oauth-device' | 'pat', login, avatarUrl, authConfig }` in unified Main-process SQLite (same convention as [userProvider.ts](../../../../src/main/data/db/schemas/userProvider.ts), without `safeStorage`). In `gh-cli` mode, tokens are read on demand via `gh auth token` and not copied into SQLite. Raw tokens never leave Main or appear in logs. |
| `TurnVcsSnapshot` | **Main Persist `Cache`** (LRU-bounded, no SQLite table); keyed by `(sessionId, repoKey, assistantMessageId)` | Disposable & GC-bound auxiliary state: `{ beforeTreeOid, afterTreeOid, headOidBefore, headOidAfter, status, capturedAt }`. Because unreferenced Git loose tree objects are already pruned by `git gc`, storing OIDs in Main persist cache survives restarts while avoiding unnecessary SQLite tables; missing/GC'd OIDs gracefully render as "Snapshot expired". |
| `ChangeReviewState` | **Renderer/Main Persist `Cache`** (`usePersistCache`, LRU-bounded, no SQLite table); keyed by `(sessionId, repoKey, scopeKey, filePath)` | Disposable UI review progress: `{ reviewedFingerprint, reviewedAt }`. Survives reloads without SQLite schema/migration overhead; fingerprint mismatch on later edits automatically resets reviewed status. |
| PR / CI / Timeline projections | **Memory `Cache`** (no SQLite table); keyed by `(repoRef, headBranch)` | Remote source-of-truth projections cached in Main; refreshed on demand or while the PR panel is visible. |

#### Built-in plugin lifecycle (`Enable`, `Disable`, `Clear Cache`, `Sign Out`)

As first-party built-in plugins, `plugins/git` and `plugins/github` support **Enable / Disable**, **Clear Cache**, and explicit domain actions (**Sign Out**, **Remove Worktree**), and do **not** expose Uninstall (general third-party Uninstall semantics live in [module boundaries](../architecture/2026-12-02-plugin-module-boundaries.md)):

- **Disabling `plugins/git`**: immediately disposes its `DisposableStore` (removing the `Changes` right panel, session header branch pill, sidebar worktree badge, `agent.session.createOptions`, UI Context Keys, `agent.turn.*` snapshot hooks, and `agent.context.provide`), while **preserving** the user's Git repositories, worktree directories on disk, and `vcs_worktree_binding` rows so re-enabling restores state seamlessly.
- **Disabling `plugins/github`**: immediately disposes the `PR` right panel, stops background PR/CI polling, removes `codeHosting.*` Context Keys and PR prompt context injection, while **preserving** `code_hosting_account` (explicit **Sign Out** deletes credentials for that host).
- **Clear Cache**: clears disposable `TurnVcsSnapshot`, `ChangeReviewState`, and PR/CI/timeline caches without touching user worktrees, `vcs_worktree_binding`, or `code_hosting_account`.

### 4. Business logic: Git Worktree and Target Branch

1. **Session creation and true workspace binding**:
   - When creating a session for a Git repository workspace, the `agent.session.createOptions` slot lets the user choose **Current Checkout** or **New Git Worktree** (or pick an existing linked worktree).
   - For **New Git Worktree**: Cherry resolves default `targetBranch` in order (`origin/HEAD` -> `main` / `master` -> current branch), suggests a new branch name (handling name collisions cleanly), creates the worktree in `session.create.before` under `application.getPath('feature.vcs.worktrees')/<repoHash>/<slug>` (or a user-selected directory), registers that path as the session's real `agent_workspace` (`type: 'user'`), and writes `vcs_worktree_binding` in `session.created`.
   - Every Agent runtime (Pi Durable, Claude Code, Codex, ACP), file tree, `Changes` panel, and `PR` panel operates directly on that bound worktree directory.
2. **Target Branch management**:
   - Displayed as an editable pill in the session header (`agent.session.header`) and `Changes`/`PR` panels (e.g., `feat/auth -> main`).
   - Switching `targetBranch` persists to `vcs_worktree_binding.targetBranch` (or session-scoped binding for non-worktree Git sessions) and immediately updates `vs <targetBranch>` diffs, commit list range, PR matching, and `Create PR` base branch.
3. **Health checks, prompt context, and safe cleanup**:
   - Validate repository identity via `git rev-parse --git-common-dir` and `--show-toplevel` on session activation and before turns; support detached HEAD explicitly without treating it as an error.
   - Inject concise branch, `targetBranch`, worktree path, and conflict status via `agent.context.provide` before each turn. If a worktree directory was deleted or corrupted externally, mark status `missing`/`invalid` and inject an unavailability warning blocking silent fallback to the primary checkout.
   - Trashing or deleting a session **never** silently deletes a worktree directory. Explicit **Remove Worktree** checks dirty working tree and unpushed commits (`ahead > 0`) first and requires explicit confirmation before `git worktree remove` (with `--force` only on confirmed override).

### 5. Business logic: Per-turn snapshots and `Changes` right panel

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
   - **View modes**: toggle between **File Tree** (using `@cherrystudio/ui` `TreeView` with single-child directory compaction, e.g. `src/main/services`) and **Flat List** (filename + dimmed parent path), with path filter and `+add/-del` counts.
   - **Reviewed workflow**: every file row and diff header exposes a one-click **Reviewed** button. Progress displays as `X/Y reviewed`, paired with a **Hide reviewed** filter and **Mark Reviewed & Next** navigation in the diff viewer. When a file's diff fingerprint changes in a subsequent turn or edit, reviewed state resets automatically and surfaces a "Modified since reviewed" badge.
   - **Diff viewer**: clicking any file renders inline or split diff via `@pierre/diffs` (reusing [AgentFileDiffRenderer.tsx](../../../../src/renderer/components/chat/messages/tools/agent/AgentFileDiffRenderer.tsx) and its worker pool).
   - **Mutating Git actions**: per-file and batch **Stage**, **Unstage**, **Discard** (with confirmation, explicitly warning when deleting untracked files), and inline **Commit** (message input, `Amend` toggle, and one-click "Stage all & Commit" when index is empty).

### 6. Business logic: GitHub authentication and `PR` right panel

1. **Dual-track GitHub authentication (per host, default `github.com`, extensible to GHE)**:
   - Resolution order: stored account in `code_hosting_account` (`oauth-device` / `pat` / explicit `gh-cli`) -> auto-probe local `gh auth status --hostname <host>` for zero-config sign-in.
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

### 7. Draft internal contracts (`@cherrystudio/plugin-sdk`)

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

To keep `packages/plugin-sdk`, `plugins/git`, `plugins/github`, and Cherry's host code cleanly isolated:

- **Compile-time & type-system boundaries**:
  - Standalone `tsconfig` files in `packages/plugin-sdk`, `plugins/git`, and `plugins/github` with zero host path aliases (`@main/*`, `@renderer/*`, `@data/*`, `@application`, `@logger`, `@shared/*`) and split runtime libs (`shared` = ES2022 only; `server` = Node without DOM/JSX; `ui` = DOM + JSX without Node); sealed `package.json` `exports` (`./shared`, `./server`, `./ui`).
  - Discriminated unions (`VcsHead` separating `branch` vs `detached`, `TurnVcsSnapshot` separating `captured` vs `skipped-*`/`failed`, `CodeHostingAuthStatus` with no `token` field on UI DTOs), restrained domain type distinctions (keeping host `string` IDs unbranded until existing `MiniAppId`/`RuntimeId` brands are unified, while distinguishing confusable values like `TreeOid` vs `CommitSha`), open `PluginErrorCode` aligned with [IpcError](../../../../src/shared/ipc/errors/IpcError.ts), minimal host-verified `CallContext`, domain-owned typed Hook Tokens (`ctx.hooks.tap`), separated `ServerPluginContext` / boot-time `UiPluginContext` / render-time React hooks, `@orpc/contract` routers + `@standard-schema/spec` validation (zero Zod in Renderer), typed `SlotMap`, and host-owned `DisposableStore` cleanup.
- **Oxlint `overrides` in [.oxlintrc.json](../../../../.oxlintrc.json) (`oxlint --deny-warnings`)**:
  - `plugins/**/*.{ts,tsx}`: ban host aliases, `electron`, `better-sqlite3`, `drizzle-orm/**`, relative imports into `src/{main,renderer,shared,preload}/**`, `window.api`, and `window.electron`.
  - `plugins/*/**/*.{ts,tsx}`: ban `@cherrystudio/plugin-*` and `**/plugins/**` (zero cross-plugin imports between `plugins/git` and `plugins/github`).
  - `plugins/*/src/{shared,server,ui}/**` & `packages/plugin-sdk/src/**`: enforce strict cross-runtime bans, ban `child_process` `exec`/`execSync` in `plugins/*/src/server/**` (requiring `execFile` argument arrays), and apply Cherry's renderer UI rules to `plugins/*/src/ui/**`.
  - `src/main/**` & `src/renderer/**` (excluding only `src/main/services/plugins/registerBuiltinPlugins.ts` and `src/renderer/services/plugins/registerBuiltinUiPlugins.ts`): ban `@cherrystudio/plugin-*`, `**/plugins/**`, and deep `@cherrystudio/plugin-sdk/{src,dist}/**` imports so `AgentRightPane.tsx`, `SettingsPage.tsx`, `VcsService`, and `CodeHostingService` can never import concrete plugins directly.
- **Boundary tests**: add `tests/boundary/dependencies.test.ts` (matching [agent-behavior boundary tests](../../../../packages/agent-behavior/tests/boundary/dependencies.test.ts)) for `packages/plugin-sdk`, `plugins/git`, and `plugins/github` checking sealed `exports`, allowlisted runtime `dependencies`, and lockfile parity.

### 9. Vertical delivery plan (stacked PRs)

| Layer | Scope | Verification boundary |
| --- | --- | --- |
| PR 0 (Spec) | This bilingual Spec (`2026-12-03-git-github-plugins`) and plugin architecture updates in `2026-12-02-plugin-module-boundaries` | `pnpm docs:check` and semantic review |
| PR 1 | `packages/plugin-sdk` (`VcsProvider`, `CodeHostingProvider`, discriminated-union DTOs, open `PluginErrorCode`, typed Hook Tokens, `defineServerPlugin`, `defineUiPlugin`, `/ui` multi-shape `SlotRegistry` + host hooks + `DisposableStore`), oRPC `IpcApiLink` / `RPCHandler` over `plugin.rpc.*`/`plugin.event`, `RightPanel` slot bridge, `Settings > Plugins` route/slot, `CommandContextKeyProvider` bridge, `PluginRegistryService`, `"plugins/*"` workspace wiring, `.oxlintrc.json` isolation overrides, and boundary dependency tests | Package unit & boundary tests + `oxlint --deny-warnings` + `AgentRightPane` & `SettingsPage` regression tests |
| PR 2 | `plugins/git` `server/` (`VcsProvider`, turn/session hooks, `agent.context.provide`), `VcsService`, `vcs_worktree_binding` SQLite table, Main persist-cache per-turn snapshots, `vcs.*` `IpcApi`, `plugins/git` Worktree + Target Branch UI + Git settings page | Real `git init` fixture tests, `setupTestDatabase()` migration tests, Electron worktree test |
| PR 3 | `plugins/git` `ui/` `Changes` right panel (unstaged / staged / working / vs target / commit / per-turn filters, Tree / Flat view, fingerprint-invalidated Reviewed toggle in persist `Cache`, stage/discard/commit, `@pierre/diffs`) | Renderer contract tests + live Electron diff/review walkthrough |
| PR 4 | `plugins/github` `server/` (`CodeHostingProvider`, PR prompt context), `CodeHostingService`, `code_hosting_account` table, dual auth (`gh` CLI + RFC 8628 Device Flow + PAT in unified SQLite `authConfig`), GitHub REST/GraphQL client, `code_hosting.*` `IpcApi`, GitHub settings page | Mock-HTTP, database, and token-redaction tests + live `gh`/OAuth verification |
| PR 5 | `plugins/github` `ui/` `PR` right panel (CI checks/logs + Autofix, PR review/approve/reply/resolve, merge, commit/push/pull, Resolve Conflict, timeline, Create PR) | Renderer contract tests + live Electron PR workflow verification |

## Alternatives considered

- **Implement Git and GitHub directly inside `src/renderer/features/` or `AgentRightPane.tsx`**: rejected because `AgentRightPane.tsx` is already nearly 2,000 lines and putting code inside `src/renderer/` lets it import internal renderer modules instead of validating real plugin isolation.
- **Create a separate `packages/ui-slots` package combining Command, Menu, QuickPanel, and Slots**: rejected as a kitchen-sink package; Command, Menu, and QuickPanel already have clean owners in `src/renderer/`, and the four-part client plugin contract fits naturally in `@cherrystudio/plugin-sdk/ui`.
- **Keep Git Worktree as a passive indicator without binding session `workspaceId` (as in [2026-11-13-session-worktree-indicator.md](2026-11-13-session-worktree-indicator.md))**: rejected for Cherry-managed worktrees because leaving native runtime cwd and file tree on the primary checkout causes split-brain edits.
- **Track per-turn changes only from Agent file-edit tool calls**: rejected because shell commands and external CLI runtimes modify files outside Cherry's file tools; temporary `GIT_INDEX_FILE` + `git write-tree` captures ground truth across all runtimes without touching user Git state.
- **Store `TurnVcsSnapshot` and `ChangeReviewState` in SQLite tables**: rejected as over-engineering because unreferenced Git loose tree objects are already GC-bounded and UI file-reviewed checkboxes are disposable progress state; storing both in Cherry's persist `Cache` preserves restart continuity with zero extra SQLite tables or migrations.
- **Route GitHub OAuth through `OAuthRuntimeService` or store tokens in `safeStorage`**: rejected because [OAuthRuntimeService](../../../../src/main/services/oauth/runtime/README.md) is coupled to AI `user_provider` PKCE loopback flows, and Cherry currently stores credentials uniformly in Main-process SQLite `authConfig` (deferring unified encryption to a dedicated encryption layer).
- **Add direct plugin-to-plugin communication, GitHub Skill/MCP bundling, or external plugin install/uninstall in v1**: deferred so v1 delivers end-to-end internal Git/GitHub workflows cleanly without premature complexity.

## Acceptance criteria

Verification owners below are module responsibilities, not assigned people. All criteria are pending until implementation PRs land.

- AC1 — `packages/plugin-sdk` defines `VcsProvider`, `CodeHostingProvider`, discriminated-union DTOs, open `PluginErrorCode`, domain-owned typed Hook Tokens, `defineServerPlugin`, `defineUiPlugin`, and `/ui` slots/hooks bridged into `RightPanel`, `SettingsPage`, and `CommandContextKeyProvider`; `plugins/git` and `plugins/github` live under `plugins/*` with standalone `tsconfig`, sealed `exports`, `.oxlintrc.json` boundary enforcement (zero host/cross-plugin/deep imports, no `exec`/`execSync`, only the two bootstrap allowlist files importing concrete plugins), and boundary dependency tests, communicating solely via `IpcApi` domain routes and the oRPC-backed `plugin.rpc.*`/`plugin.event` funnel with zero Zod runtime in Renderer (verification: unit, oxlint, boundary, and renderer tests; owner: plugin host and UI SDK)
- AC2 — Starting an Agent session in a new or existing Git worktree validates repository identity canonically, binds the session's real workspace to the worktree root with persisted `(sessionId, repoKey)` and `targetBranch`, handles detached HEAD and external deletion explicitly, and never deletes worktrees when trashing a session (verification: real Git fixture, database migration, and Electron tests; owner: VCS service and workspace)
- AC3 — Starting and finishing an Agent turn captures `beforeTreeOid` and `afterTreeOid` per `(sessionId, assistantMessageId, repoKey)` in Main persist `Cache` via `agent.turn.before`/`after` and a temporary `GIT_INDEX_FILE` without mutating `.git/index`, reflog, or commits (including across mid-turn commits), degrading to `skipped-large` or `failed` on timeout/oversize without blocking the turn (verification: real Git fixture and runtime hook tests; owner: VCS turn snapshot)
- AC4 — The `Changes` right panel filters diffs accurately by `unstaged`, `staged`, `all working`, `vs targetBranch` (merge-base three-dot), individual `commit`, and `per turn`, toggles between File Tree and Flat List views, and renders file diffs with `@pierre/diffs` (verification: renderer and Electron tests; owner: Changes panel)
- AC5 — Toggling the quick **Reviewed** button persists state in persist `Cache` per `(sessionId, repoKey, scopeKey, filePath)` keyed by diff fingerprint, updates reviewed counts and "Hide reviewed" / "Mark Reviewed & Next", and automatically invalidates reviewed status when the file changes again (verification: unit and renderer tests; owner: Changes panel)
- AC6 — Stage, unstage, discard, commit, push (with `-u` and explicit confirmation before `--force-with-lease`), pull, and target-branch switching execute via `VcsProvider` argument arrays (system Git or Windows MinGit fallback), refresh `Changes` and `PR` state, and surface conflicts cleanly (verification: real Git fixture tests on macOS/Windows/Linux CI; owner: Git provider)
- AC7 — GitHub `CodeHostingProvider` authenticates via auto-detected `gh` CLI login, RFC 8628 GitHub OAuth Device Flow, or PAT fallback, persists Cherry-owned credentials in unified `code_hosting_account.authConfig` SQLite storage without `safeStorage`, and never leaks raw tokens to renderer state, diagnostics, or logs (verification: main unit, database, and redaction tests; owner: CodeHosting auth)
- AC8 — The `PR` right panel detects or creates the PR for the session's branch and `targetBranch`, displays CI checks and trimmed logs, review threads, and chronological timeline, and supports approve/request-changes/comment, inline reply/resolve, merge/squash/rebase (disabled with reason when blocked/conflicted), and commit/push/pull (verification: mocked HTTP contract tests and Electron walkthrough; owner: GitHub provider and PR panel)
- AC9 — Triggering **Autofix** on a failing CI check, **Resolve Conflict**, or **Address with Agent** on a review thread submits a bounded structured prompt into the active Agent session through normal runtime admission without bypassing tool approvals or mutating files silently (verification: main and Electron integration tests; owner: PR panel and Agent handoff)
- AC10 — Non-Git workspaces and non-GitHub remotes degrade cleanly with clear empty/unsupported states and zero background polling, and optional GitHub Skills/MCP remain unbundled unless explicitly added later (verification: renderer and unit tests; owner: UI slots and CodeHosting service)
- AC11 — `Settings > Plugins` (`/settings/plugins/$pluginId`, indexed by `settingsSearch`) renders Git and GitHub settings pages (declarative schema fields + interactive GitHub auth card), `agent.context.provide` injects branch/worktree/conflict status (and optional PR summary) into turn context, and UI Context Keys gate Git/GitHub commands in `CommandContextKeyProvider` (verification: unit, renderer, and Electron tests; owner: Settings slots and plugin context)

## Risks

- **Large repositories and unignored artifacts during per-turn snapshots**: running temporary-index `git add -A` in huge monorepos with unignored build folders can be slow or leave loose Git objects. Mitigate with strict `timeoutMs` and untracked file-count caps (`skipped-large` fallback), executing snapshots off the token-streaming hot path, and relying on standard Git GC.
- **GitHub OAuth Device Flow Client ID**: RFC 8628 Device Flow requires a registered GitHub OAuth App Client ID (no client secret). Until an official Client ID is configured in build settings, `gh` CLI auto-reuse and PAT work out of the box and Device Flow accepts a configurable Client ID.
- **GitHub API rate limits and large CI logs**: polling PR checks/timeline across multiple open tabs can burn quotas, and raw job logs can reach tens of megabytes. Poll only when the PR panel is active/visible, use conditional ETags plus manual refresh, and tail-truncate fetched logs before sending to the renderer or Autofix prompts.
- **Worktree lifecycle and disk hygiene**: creating many managed worktrees can accumulate disk space or break if deleted externally. Revalidate worktree health on session activation, provide explicit cleanup with dirty/unpushed checks, and never auto-delete unmerged work.
- **Concurrent Git index locks**: concurrent user/Agent `git` commands and background refreshes can collide on `.git/index.lock`. Temporary `GIT_INDEX_FILE` for snapshots, `--no-optional-locks` on read queries, and per-`repoCommonDir` mutation queuing in `VcsService` minimize contention.
