# Agent Note: Diff review state persistence, layout alignment, filtering, reviewed tracking, and performance

Status: proposed

English | [中文](2026-12-27-diff-review-state-layout-and-performance.zh.md)

## Problem

The [host diff surface](../../implemented/architecture/2026-12-15-host-diff-surface.md) unified diff rendering and right-panel review in `DiffReviewPanel` and established the plugin contract `agentDiffSourcePoint`. Real-world usage across large repositories and multi-turn agent sessions exposed six systemic UX, data-model, and performance defects that cannot be fixed reliably with ad-hoc UI patches:

1. **Wrong default scope caused by an initialization race**: Opening the Changes panel frequently locks onto the built-in `session:all` scope (which includes temporary `.gitignore`-excluded scripts written by agent tools such as `.context/cherry-electron-dev/*`) instead of the higher-priority Git workspace/comparison scope.
2. **Zero state persistence**: Selected scope, search query, diff style (`unified` / `split`), line wrap, file-tree visibility, and filter choices live in ephemeral component `useState` and reset on every session switch, pane close, or restart.
3. **Duplicate and ambiguous comparison chrome**: In branch-comparison mode, both the left scope picker (`Compare main ⌄`) and the right VCS header action (`Compare ⎇ main ⌄`) render the same phrase with different menus behind them.
4. **Layout and settings mismatch with the Files pane**: Unlike `ArtifactPane`, `DiffReviewPanel` uses a different tree-toggle icon (`PanelLeft` instead of `List`), cannot place the file tree on the right, hardcodes a fixed `w-64` tree column without resize persistence, omits a `MoreHorizontal` settings menu (and workbench `renderHeaderMenu` integration), and scatters unpersisted wrap/style toggles in the header.
5. **Missing review workflow controls**: Users cannot filter out test files, generated/lockfiles, gitignored files in session scopes, or already-reviewed files; search currently filters only the tree while leaving all sections rendered in the diff column; and users cannot mark individual file sections as reviewed with automatic invalidation when content changes.
6. **Severe latency and memory scaling issues**: Opening the panel runs three sequential VCS RPC rounds including a 50-commit log query; scrolling through files spawns unfiltered full-repository `git diff --name-status` and `git status` subprocesses per file with no concurrency cap and no client cache for plugin diffs; and activated Pierre ShadowDOM sections stay mounted indefinitely without offscreen dehydration.

This Spec extends the [host diff surface](../../implemented/architecture/2026-12-15-host-diff-surface.md) with explicit domain models, storage ownership, protocol extensions, invariants, and performance bounds for `DiffReviewPanel`, `agentTurnDiffModel`, and `plugins/vcs`.

## Current behavior and evidence

Measured against `main` (`893bf6295b39`) across `src/renderer/components/diff/`, `src/renderer/components/chat/panes/`, `src/renderer/pages/agents/diff/`, and `plugins/vcs/`:

| Area | Current baseline | Observed defect |
| --- | --- | --- |
| Scope settlement | [`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) sets `SCOPE_INITIAL_SETTLE_GRACE_MS = 150`. [`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts) (`order: 10`) executes 3 sequential RPC rounds (`status` → `Promise.all([resolveTargetBranch, getCurrentBranch, turns])` → `commits(limit: 50)`), while built-in `host.session-turns` (`order: 100`) resolves synchronously. | Whenever VCS `listScopes` exceeds 150ms, `graceTimer` publishes `session:all` and locks `selectedScope`; once VCS resolves later, `flatScopes.find((item) => item.key === current?.key)` preserves `session:all`. |
| State persistence | `SessionDiffReviewPanel` is keyed by `[sessionId, workspaceId, workspacePath]` and stores `selectedScope`, `searchQuery`, `showTree`, `diffStyle`, and `overflow` in component `useState`. | Every session switch, panel close/reopen, or restart wipes scope, filters, layout, and view options. |
| Comparison header | [`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts) sets comparison scope `label` to `${t('changes.compare_prefix')} ${displayRef}`, and [`VcsDiffHeaderActions.tsx`](../../../../src/renderer/components/plugins/versionControl/VcsDiffHeaderActions.tsx) also renders `${t('changes.compare_prefix')}` + `GitRefPicker` on the right. | Two separate controls both read `Compare main ⌄`, obscuring which dropdown changes scope mode vs. comparison base ref. |
| Files-pane alignment | [`ArtifactPane.tsx`](../../../../src/renderer/components/chat/panes/ArtifactPane.tsx) and [`ArtifactPaneSettingsMenu.tsx`](../../../../src/renderer/components/chat/panes/ArtifactPaneSettingsMenu.tsx) use `List` icon, `SPLIT_MIN_WIDTH_PX = 672`, `ResizablePanelGroup` (`ui.agent.file_pane.tree_width`), `ui.agent.file_pane.unpinned_tree_workspaces`, `feature.agent.file_pane.tree_position` (`left` / `right`), `feature.agent.file_pane.word_wrap`, and workbench `renderHeaderMenu`. | `DiffReviewPanel` uses `PanelLeft`, `540px` breakpoint, fixed `w-64` left-only tree, inline unpersisted `WrapText`, and no settings menu or workbench header-menu integration. |
| Filtering & ignored files | [`DiffFileTree.tsx`](../../../../src/renderer/components/diff/DiffFileTree.tsx) calls `filterDiffFiles(files, searchQuery)` locally; [`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) maps raw `files` into `<DiffFileSection>`. [`agentTurnDiffModel.ts`](../../../../src/renderer/pages/agents/diff/agentTurnDiffModel.ts) projects every `Write`/`Edit`/`MultiEdit` tool call with no ignore check. | Tree and diff body diverge under search; `.gitignore`-excluded temp files appear in session diffs; no hide-tests, hide-generated, hide-ignored, or hide-reviewed controls exist. |
| Reviewed tracking | No reviewed state or content-sensitive digest exists. [`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts) builds `fingerprint` from `${kind}:${previousPath}:${additions}:${deletions}:${binary}`. | Users cannot track section-level review progress; line-count fingerprints cannot detect same-length edits. |
| Per-file diff fetching & caching | [`diff.ts`](../../../../plugins/vcs/src/server/diff.ts) `readFileDiff` runs `resolveRevision` (`git merge-base`), unfiltered full-repo `git diff --find-renames --name-status -z`, and `readUntrackedPaths` (`git status --porcelain=v1`) on every single file request. [`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) skips `DiffFileCache` whenever `owner.pluginId` is set. | Scrolling 50 files triggers 150+ unthrottled git subprocesses with zero renderer cache reuse. |
| Rendered DOM & scroll-spy | [`DiffFileSection.tsx`](../../../../src/renderer/components/diff/DiffFileSection.tsx) latches `activated` one-way (`false → true`) and never unmounts offscreen `<StyledDiffView>`. `content-visibility: auto` was removed in `#30286` due to Chromium ShadowDOM crashes. `syncSelectionToScroll` loops `getBoundingClientRect()` over sections on scroll. | Large diffs accumulate dozens of live Pierre ShadowDOM trees in memory and cause scroll jank. |

## Bounded context and domain model

Diff review spans four orthogonal state planes that MUST NOT be conflated:

1. **Scope catalog and resolution**: Available scopes split into **primary scopes** (comparison, working tree, staged/unstaged, session aggregate — fast, needed immediately on open) and **history scopes** (commit list, historical turn snapshots — deferred until menu expansion or direct target lookup).
2. **Global view and filter preferences**: Durable user habits that apply across workspaces and sessions (`diff_style`, `word_wrap`, `tree_position`, `hide_tests`, `hide_ignored`, `hide_generated`, `hide_reviewed`, `auto_collapse_reviewed`).
3. **Workspace layout geometry**: Regenerable UI geometry shared across sessions within the same desktop installation (`tree_width`, `unpinned_tree_workspaces`, and global `last_scope_preference` fallback).
4. **Session review continuity**: Per-session/workspace working state (`selectedScope`, `searchQuery`, and per-scope `reviewedByScope` map binding each `filePath` to a content-sensitive `contentDigest` and `reviewedAt` timestamp).

### Core domain entities and storage schema

Following [Data System Reference](../../../../docs/dev/references/data/README.md):

| Data plane | Storage tier | Schema keys & shape | Lifecycle & bounds |
| --- | --- | --- | --- |
| User view & filter settings | `PreferenceService` (SQLite, cross-window synced) | `feature.agent.diff_pane.diff_style`: `'unified' \| 'split'` (default `'unified'`); `feature.agent.diff_pane.word_wrap`: `boolean` (default `true`); `feature.agent.diff_pane.tree_position`: `'left' \| 'right'` (default `'left'`); `feature.agent.diff_pane.hide_tests`: `boolean` (default `false`); `feature.agent.diff_pane.hide_ignored`: `boolean` (default `true`); `feature.agent.diff_pane.hide_generated`: `boolean` (default `false`); `feature.agent.diff_pane.hide_reviewed`: `boolean` (default `false`); `feature.agent.diff_pane.auto_collapse_reviewed`: `boolean` (default `true`) | Permanent until changed; schema-validated via `pnpm data:generate`. |
| Panel layout & fallback scope | Renderer Persist Cache (`CacheService` persist tier) | `ui.agent.diff_pane.tree_width`: `number` (default `256`, clamped `180..480`); `ui.agent.diff_pane.unpinned_tree_workspaces`: `string[]` (default `[]`); `ui.agent.diff_pane.last_scope_preference`: `{ sourceId: string; scopeKind: DiffScopeKind } \| null` (default `null`) | Survives restart; regenerable UI state mirroring `ui.agent.file_pane.*`. |
| Session review state & reviewed sections | Renderer Persist Cache (`CacheService` persist tier) | `ui.agent.diff_pane.session_review_state`: bounded LRU map `Record<string, DiffSessionReviewRecord>` keyed by `sessionId \|\| workspacePath` | Bounded to max 64 sessions, max 16 scopes per session, max 500 reviewed files per scope; oldest entries evicted deterministically by `updatedAt` / `reviewedAt`. |
| Runtime diff & parsed AST cache | In-memory bounded LRU (`DiffFileCache` + `WeakMap`) | Keyed by `${ownerKey}\0${file.path}`, versioned by `contentDigest` (or timeline identity for built-in sources) | Process lifetime; 4 MiB / 32-entry budget per panel instance, cleared on unmount or explicit refresh. |

```ts
export interface DiffReviewedFileEntry {
  readonly contentDigest: string
  readonly reviewedAt: number
}

export interface DiffSessionReviewRecord {
  readonly updatedAt: number
  readonly selectedScope?: {
    readonly sourceId: string
    readonly scopeId: string
    readonly scopeKind: DiffScopeKind
  }
  readonly searchQuery?: string
  readonly reviewedByScope?: Readonly<Record<string, Readonly<Record<string, DiffReviewedFileEntry>>>>
}
```

### Protocol and SDK contract extensions

All additions to `@cherrystudio/protocol/ui/diff` and `@cherrystudio/plugin-sdk/ui/agent` remain strictly domain-neutral (zero VCS or forge vocabulary):

- **`DiffScopeDescriptor.triggerLabel?: string`**: Concise mode label displayed in the left scope-picker trigger (e.g., `"Compare branch"`), while `label` carries full context inside menus (e.g., `"Compare branch · main"`).
- **`DiffFileSummary.contentDigest?: string`**: Content-sensitive revision token that changes whenever the file's diff content changes. Never derived solely from addition/deletion line counts.
- **`AgentDiffSourceContribution.listHistoryScopes?(ctx)`**: Optional deferred scope loader for historical snapshots and turn checkpoints, invoked lazily when opening the scope picker or resolving an explicit history target.
- **`AgentDiffSourceContribution.scopeAdornment?: ComponentType<AgentDiffHeaderActionProps>`**: Optional inline parameter control rendered immediately to the right of the scope picker (for example, the VCS target-ref selector `[⎇ main ⌄]` without repeating `"Compare"`), distinct from right-aligned `headerActions`.
- **`AgentDiffSourceContribution.classifyIgnoredPaths?(ctx, paths)`**: Optional batched ignore classifier returning the subset of paths excluded by workspace ignore rules.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Preference keys, persist cache schemas, and LRU eviction logic | **Host Data & Diff Model** (`src/shared/data/`, `src/renderer/components/diff/diffReviewStorage.ts`) | All keys follow `INV-DATA-03`; storage helpers are pure, schema-guarded, and independent of React rendering. |
| Deterministic scope resolution, filter pipeline, reviewed state machine, layout split, settings menu, fetch scheduler, and section dehydration | **Host Diff Surface** (`src/renderer/components/diff/`) | Owns `DiffReviewPanel`, `DiffFileTree`, `DiffFileSection`, `DiffPaneSettingsMenu`, and `StyledDiffView`; integrates with `AgentRightPane` via `renderHeaderMenu` / `AgentResourceHeaderControls` just like `ArtifactPane`. |
| Workspace ignore fallback for non-VCS sessions | **Host Main File Service** (`src/main/services/file/tree/gitignore.ts` via existing/narrow IPC) | Used only when no plugin supplies `classifyIgnoredPaths`; never imports VCS plugin internals. |
| Built-in session/turn diff aggregation & deterministic hunk digests | **Host Agent Diff Model** (`src/renderer/pages/agents/diff/agentTurnDiffModel.ts`) | Computes content-sensitive `contentDigest` in memory from canonical edit steps with zero disk/CLI I/O during turn settlement. |
| Fast VCS primary scopes, deferred history scopes, batched ignore check, content-sensitive git digests, path-scoped `readFileDiff`, and `scopeAdornment` | **VCS Plugin** (`plugins/vcs/`) | Implements `listScopes` (parallel primary RPCs), `listHistoryScopes` (commits + turn snapshots), `classifyIgnoredPaths` (`git check-ignore --stdin -z`), `scopeAdornment` (ref picker without duplicate prefix), and revision/hint-backed `readFileDiff` without touching `@pierre/diffs`. |

## Invariants

This Spec preserves `INV-DATA-01` through `INV-DATA-06` in [Data System Reference](../../../../docs/dev/references/data/README.md) and establishes the following diff-review invariants:

- **`INV-DIFF-01` (Deterministic race-free scope resolution)**: Initial scope selection follows strict precedence: (1) explicit unconsumed `DiffReviewTarget`, (2) session's persisted `selectedScope` if present in resolved scopes, (3) global `last_scope_preference` matching `(sourceId, scopeKind)`, (4) highest-order (`order` ascending) non-history primary scope. A lower-order source resolving earlier MUST NEVER permanently lock initial selection while a higher-order or remembered source is still pending unless `userInteracted === true` or the pending source times out/fails.
- **`INV-DIFF-02` (Single canonical filtered file list)**: `DiffFileTree`, the scrollable `DiffFileSection` list, scroll-spy highlight, and reviewed progress counters MUST all consume the exact same `visibleFiles` array produced by one pure filter pipeline (`query`, `hideTests`, `hideIgnored`, `hideGenerated`, `hideReviewed`). When `files.length > 0 && visibleFiles.length === 0`, the panel MUST render a filtered-empty notice with a one-click filter reset action rather than the empty-diff state.
- **`INV-DIFF-03` (Single unambiguous comparison chrome)**: Comparison scopes MUST render their mode label once in the scope picker (`triggerLabel`) and their editable parameter once in the adjacent `scopeAdornment` control. Plugins MUST NOT repeat the scope mode prefix inside `scopeAdornment` or duplicate the scope picker in `headerActions`.
- **`INV-DIFF-04` (Files-pane layout and chrome parity)**: `DiffReviewPanel` MUST match `ArtifactPane`'s tree toggle icon (`List`), wide-mode position-following toggle placement (`left` / `right`), `SPLIT_MIN_WIDTH_PX = 672` breakpoint, `ResizablePanelGroup` (`180px..480px`, `preserve-pixel-size`) with persisted width and per-workspace unpinned state, and `MoreHorizontal` settings menu (including workbench `renderHeaderMenu` integration).
- **`INV-DIFF-05` (Content-sensitive reviewed invalidation)**: A file section is `reviewed` if and only if its stored `DiffReviewedFileEntry.contentDigest` strictly equals the file's current `contentDigest`. Any content edit—even when `+additions` and `-deletions` remain unchanged—MUST produce a different `contentDigest`, invalidate the reviewed flag, and re-expand the section if it was auto-collapsed.
- **`INV-DIFF-06` (No O(N) full-repo git scans per file and universal diff caching)**: `readFileDiff` in `plugins/vcs` MUST NOT run unfiltered full-repo `git diff --name-status` or `git status` per individual file request when summary metadata/revision context is available. The host MUST cache both built-in and plugin file diffs in `DiffFileCache` keyed by `(ownerKey, file.path)` and versioned by `contentDigest`, and bound concurrent `loadFileDiff` requests (≤ 4 in-flight per panel).
- **`INV-DIFF-07` (Bounded live Pierre DOM without `content-visibility`)**: Collapsed/reviewed sections MUST unmount `<StyledDiffView>` immediately. Offscreen sections outside the viewport overscan window MUST dehydrate into height-preserving placeholders (never using CSS `content-visibility: auto`, preserving the `#30286` crash prevention guarantee), while pinning sections with open comment drafts against dehydration. Scroll-spy MUST NOT run per-frame `getBoundingClientRect()` loops across all sections.
- **`INV-DIFF-08` (Bounded storage and corruption tolerance)**: Persisted session review state MUST enforce deterministic LRU bounds on every write and gracefully discard malformed entries without blocking panel render.

## Lifecycle, failure, and recovery

| Stage | Commit point & normal behavior | Failure / edge case | Recovery behavior |
| --- | --- | --- | --- |
| Panel open & scope settlement | Parallel `listScopes` across all sources (`vcsDiffSource` runs `status`, `resolveTargetBranch`, and `getCurrentBranch` in one parallel round; history deferred). | VCS source is slow (> grace window) or fails (`GIT_NOT_REPO`). | While VCS is pending and `userInteracted === false`, panel either waits briefly or shows provisional fallback and upgrades cleanly when VCS settles; on `GIT_NOT_REPO` or error, falls back cleanly to `host.session-turns`. |
| History menu expansion | Opening the scope dropdown triggers `listHistoryScopes` once per refresh epoch (cached until next refresh/VCS event). | History RPC fails or is aborted on menu close. | Primary scopes stay usable; history submenu shows empty/retry without failing the panel. |
| Ignore classification (`hideIgnored`) | On non-VCS scopes (e.g., `session:all`), host batches current file paths once to `classifyIgnoredPaths` (VCS `git check-ignore --stdin -z` or host `.gitignore` fallback). | Non-Git workspace, plugin disabled, or classifier error. | Returns empty ignored set; files remain visible and panel logs a warning without throwing. |
| Per-file diff load | Scheduler dispatches up to 4 concurrent `loadFileDiff` calls prioritized by viewport proximity; results enter `DiffFileCache` keyed by `contentDigest`. | File disappears between `listFiles` and `loadFileDiff`, or user switches scope mid-flight. | In-flight requests abort via `AbortController`; missing file shows per-section retry/refresh banner without blanking other sections. |
| Reviewed toggle & content change | Clicking Reviewed writes `{ contentDigest, reviewedAt }` to bounded persist cache and collapses section if `auto_collapse_reviewed` is on. | Agent edits file or user modifies working tree; `listFiles` returns new `contentDigest`. | Digest mismatch clears `reviewed` state automatically, restores section expansion, and removes stale entry on next write; if a plugin omits `contentDigest`, host hashes fetched diff content or disables persisted cross-refresh reviewed pinning with a session-only fallback. |
| Offscreen dehydration & scroll | Leaving viewport overscan (`±1200px`) captures last measured section height and unmounts `<StyledDiffView>`, keeping `FileDiffMetadata` in bounded `WeakMap`/LRU cache. | User is editing an inline `FileCommentBox` or jumps directly from file tree. | Sections with active comment drafts stay pinned; tree click activates target section immediately and scrolls to it once layout stabilizes. |
| Storage corruption / quota | Every persist write validates shape and trims LRU buckets (`≤ 64` sessions, `≤ 16` scopes, `≤ 500` files). | Corrupted JSON or `localStorage` quota exceeded. | Malformed records reset to empty defaults; quota error drops oldest session buckets and falls back to in-memory state for the current run. |

## Falsifiable assumptions and revisit conditions

- **Renderer Persist Cache suffices for reviewed progress and filters**: Assumes section-level reviewed checkmarks and filter presets are single-device working state where bounded `localStorage` persistence (~200–400 KiB worst case across 64 sessions) meets durability needs without a SQLite migration. *Revisit condition*: Promote reviewed state to `DataApi` (SQLite) if multi-device sync, cross-machine backup, or durable GitHub PR review synchronization is required.
- **Dedicated `feature.agent.diff_pane.*` preferences over sharing `feature.agent.file_pane.*`**: Assumes users often want `word_wrap: true` in the Files editor while preferring unwrapped split diffs, or tree-on-right in one pane independently of the other, while still expecting identical menu structure and defaults. *Revisit condition*: Unify `tree_position` into a single shared right-pane preference if user feedback shows switching both panes separately feels repetitive.
- **Height-preserving overscan dehydration avoids full virtual-scroll list complexity**: Assumes changed-file lists in typical agent reviews (1–300 files) render lightweight collapsed/dehydrated headers cheaply in normal flow while keeping only ≤ 16 live Pierre ShadowDOM trees mounted, avoiding virtualizer dynamic-height jitter when expanding hunks or inline comment boxes. *Revisit condition*: Adopt a dynamic-height virtualizer (`@tanstack/react-virtual`) if reviews routinely exceed 500+ changed files and header DOM nodes alone exceed frame budgets.
- **Deterministic built-in path rules cover "Hide tests" and "Hide generated"**: Assumes standard repository conventions (`__tests__/`, `*.test.*`, `*.spec.*`, `tests/`, `*.stories.*`, lockfiles, `*.snap`, `*.min.*`, `*.map`, `dist/`, `generated/`) satisfy most reviews without exposing custom glob syntax in v1. *Revisit condition*: Add user-configurable exclude glob patterns in Preferences if teams hit repeated false positives/negatives.

## Alternatives considered

- **Increasing `SCOPE_INITIAL_SETTLE_GRACE_MS` from 150ms to 1500ms without changing VCS or settlement rules**: Rejected because slow repositories can still exceed any fixed timer, blocking initial paint for 1.5s hurts perceived speed, and locking onto a provisional scope on timeout remains structurally racy.
- **Filtering `.gitignore` paths inside `agentTurnDiffModel.ts` directly**: Rejected because `agentTurnDiffModel.ts` is a pure in-memory renderer model (`AC3` of the [host diff surface](../../implemented/architecture/2026-12-15-host-diff-surface.md)) that must stay free of filesystem and CLI I/O during turn settlement, and users occasionally want to uncheck "Hide ignored" to inspect a generated script.
- **Storing reviewed state in SQLite via a new DataApi table**: Rejected for v1 because reviewed progress is regenerable UI workflow state tied to ephemeral local scopes (`working`, `target:main`, `session:all`), and adding a schema migration + IPC CRUD layer introduces unnecessary complexity compared to bounded Renderer Persist Cache.
- **Using line counts (`+additions -deletions`) or file mtime alone for reviewed invalidation**: Rejected because replacing one line with another preserves `+1 -1` (silently hiding unreviewed edits), and git operations like branch switching can alter mtime without changing blob content.
- **Re-enabling CSS `content-visibility: auto` on `DiffFileSection`**: Rejected because commit `fd08d7ba6382` (`#30286`) confirmed Chromium renderer crashes when combining `content-visibility: auto` with Pierre ShadowDOM sections.
- **Rendering `VcsDiffHeaderActions` ref picker inside the scope dropdown submenu**: Rejected because changing comparison base ref is a frequent single-click operation while reviewing a branch; placing `[⎇ main ⌄]` immediately adjacent to `[Compare branch ⌄]` preserves one-click access while eliminating the duplicate `"Compare"` label.

## Proposal

### 1. Deterministic scope resolution & deferred history scopes

1. Add optional `listHistoryScopes?(ctx)` to `AgentDiffSourceContribution` in [`packages/plugin-sdk/src/ui/agent/index.ts`](../../../../packages/plugin-sdk/src/ui/agent/index.ts).
2. Refactor [`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts):
   - `listScopes(ctx)` runs `status`, `resolveTargetBranch`, and `getCurrentBranch` in a single `Promise.all` round and returns only primary scopes (`comparison`, `working`, `staged`, `unstaged`).
   - `listHistoryScopes(ctx)` loads `turns` and `commits` lazily when the user opens the scope dropdown (or when a direct target requests a history scope).
3. Update scope settlement in [`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx):
   - Track `userInteractedRef` (set only when the user manually picks a scope or triggers an explicit `DiffReviewTarget`).
   - Apply the 4-tier resolution order (`INV-DIFF-01`). If a lower-priority source resolves first while a higher-priority or remembered source is still pending, allow upgrading to the preferred scope once it arrives as long as `userInteractedRef.current === false`.
   - Persist manual scope picks to `ui.agent.diff_pane.session_review_state[sessionKey].selectedScope` and update global `ui.agent.diff_pane.last_scope_preference`.

### 2. Unambiguous comparison header (`triggerLabel` + `scopeAdornment`)

1. Add optional `triggerLabel?: string` to `DiffScopeDescriptor` in [`packages/protocol/src/ui/diff.ts`](../../../../packages/protocol/src/ui/diff.ts) and optional `scopeAdornment?: ComponentType<AgentDiffHeaderActionProps>` to `AgentDiffSourceContribution`.
2. In [`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts), emit `triggerLabel: t('changes.scope.compare_branch')` and `label: `${t('changes.compare_prefix')} ${displayRef}`` for comparison scopes.
3. Move the target-ref `GitRefPicker` from `VcsDiffHeaderActions` into `scopeAdornment` rendered immediately after the scope picker trigger on the left, **omitting** the redundant `"Compare"` prefix text so the header reads cleanly as `[Compare branch ⌄] [⎇ main ⌄]`.

### 3. Files-pane layout, resizable split, and settings menu alignment

1. Add `feature.agent.diff_pane.*` preference keys via the data schema generator (`pnpm data:generate`) and `ui.agent.diff_pane.*` persist cache keys in [`src/shared/data/cache/cacheSchemas.ts`](../../../../src/shared/data/cache/cacheSchemas.ts).
2. Create `DiffPaneSettingsMenu` mirroring [`ArtifactPaneSettingsMenu.tsx`](../../../../src/renderer/components/chat/panes/ArtifactPaneSettingsMenu.tsx):
   - Tree position submenu (`Left` / `Right`), `Word wrap` toggle, `Diff view` radio (`Unified` / `Split`), and `Auto-collapse reviewed files` toggle.
   - Integrate with `AgentRightPane`'s `renderHeaderMenu` / `AgentResourceHeaderControls` when docked in a workbench group, matching `ArtifactPane`.
3. Align [`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) layout mechanics with [`ArtifactPane.tsx`](../../../../src/renderer/components/chat/panes/ArtifactPane.tsx):
   - Replace `PanelLeft` with `<List size={16} />`, following `treePosition` (`left` / `right`) in wide mode (`SPLIT_MIN_WIDTH_PX = 672`).
   - Replace fixed `w-64` with `ResizablePanelGroup` + `ResizableHandle` (`180px..480px`, `preserve-pixel-size`) backed by `ui.agent.diff_pane.tree_width` and `ui.agent.diff_pane.unpinned_tree_workspaces`.

### 4. Unified filter pipeline & workspace ignore classification

1. Create a pure filter module `src/renderer/components/diff/diffFileFilters.ts` owning:
   - `isTestFilePath(path)` (matching `__tests__/`, `*.test.*`, `*.spec.*`, `tests/`, `test/`, `*.stories.*`).
   - `isGeneratedFilePath(path)` (lockfiles, `*.snap`, `*.min.*`, `*.map`, common generated output paths).
   - `filterDiffFiles(files, options)` returning `{ visibleFiles, hiddenCounts }` consumed identically by `DiffFileTree`, `DiffFileSection` list, scroll-spy, and counters (`INV-DIFF-02`).
2. Add a compact filter popover/menu button in the Diff toolbar (with active filter count badge) toggling `hideTests`, `hideIgnored`, `hideGenerated`, and `hideReviewed`, plus one-click reset when filters hide all files.
3. Add optional `classifyIgnoredPaths?(ctx, paths)` on `AgentDiffSourceContribution`:
   - `plugins/vcs` implements it via a single batched `git check-ignore --stdin -z` RPC call (`rpc.changes.checkIgnored`).
   - When `hideIgnored` is enabled on built-in session/turn scopes (`host.session-turns`), host queries active plugin classifiers (or falls back to workspace `.gitignore` via `loadGitignorePredicate`) without blocking initial render.

### 5. Content-sensitive reviewed tracking per file section

1. Upgrade content digests across sources:
   - **`plugins/vcs`**: Compute `contentDigest` during `readDiffSummary` using `git diff --raw -z` blob OIDs (combining `oldBlobOid:newBlobOid`, and for unstaged/untracked working-tree entries whose blob OID is all-zeros, combining base OID + fast content hash or `size:mtimeMs` / file buffer hash already read by `readUntrackedStat`).
   - **`agentTurnDiffModel.ts`**: Compute a deterministic fast hash (`contentDigest`) over each file's canonical edit hunks and `changeKind` in memory.
2. Add a Reviewed toggle control on every [`DiffFileSection.tsx`](../../../../src/renderer/components/diff/DiffFileSection.tsx) header and a subtle reviewed indicator + overall progress counter (`X/Y reviewed`) in the panel header / [`DiffFileTree.tsx`](../../../../src/renderer/components/diff/DiffFileTree.tsx).
3. Persist reviewed entries in `ui.agent.diff_pane.session_review_state` with deterministic LRU pruning (`diffReviewStorage.ts`). When `contentDigest` changes, automatically clear the reviewed state and re-expand the section (`INV-DIFF-05`).

### 6. End-to-end diff performance optimizations

1. **Eliminate per-file full-repo git scans in `plugins/vcs`**:
   - Extend `rpc.changes.fileDiff` input with optional summary hints (`previousPath`, `kind`) and a short-lived server-side revision cache (invalidated on VCS change events) so [`readFileDiff`](../../../../plugins/vcs/src/server/diff.ts) runs a single path-scoped `git diff --patch -- [previousPath, filePath]` (or `readNoIndexPatch` for untracked files) instead of running `git merge-base`, full-repo `git diff --name-status`, and `git status` on every file.
2. **Universal `DiffFileCache` + bounded fetch concurrency**:
   - Cache both built-in and plugin diffs in `DiffFileCache` keyed by `(ownerKey, file.path)` and versioned by `contentDigest`.
   - Gate `loadFileDiff` through a host concurrency scheduler (max 4 concurrent requests, aborting stale/scrolled-past queued jobs).
3. **Height-preserving offscreen dehydration & observer-based scroll-spy**:
   - Collapsed and reviewed sections unmount `<StyledDiffView>` immediately.
   - Track viewport intersection with a generous overscan (`±1200px`); when an unlocked section leaves overscan, store its measured height and unmount `<StyledDiffView>` while keeping a height-matched placeholder so scroll position stays stable without `content-visibility: auto`.
   - Pin any section that currently has an open `FileCommentBox` draft against dehydration.
   - Replace `syncSelectionToScroll`'s per-frame `getBoundingClientRect()` loop with an `IntersectionObserver`-driven active-section tracker.

## Compatibility and migration

- **Protocol & SDK**: All new fields (`triggerLabel`, `contentDigest`, `listHistoryScopes`, `scopeAdornment`, `classifyIgnoredPaths`) are optional; existing plugins (including `plugins/github` and third-party diff sources) continue working unmodified.
- **Preferences & Cache**: New `feature.agent.diff_pane.*` preference keys and `ui.agent.diff_pane.*` persist cache keys have safe defaults and require no SQLite schema migration (`PreferenceService` stores key-value preferences dynamically under validated schemas).
- **Incremental stacked rollout**: Implementation can ship cleanly across focused stacked PRs:
  1. Spec PR (this note).
  2. Protocol/SDK extensions + data schemas + storage/filter pure models.
  3. VCS performance (`listScopes` parallelization, `listHistoryScopes`, `contentDigest`, path-scoped `readFileDiff`, `checkIgnored`, `scopeAdornment`).
  4. Host `DiffReviewPanel` alignment (`ArtifactPane` layout/settings parity, deterministic scope resolution, unified filters, reviewed tracking, universal caching, fetch scheduler, and offscreen dehydration).

## Acceptance criteria

- AC1 — Opening the Diff panel resolves initial scope deterministically by precedence (explicit target → session remembered scope → global last scope preference → highest-order non-history primary scope), never locking onto `session:all` due to a 150ms race while VCS primary scopes are pending, and never overriding an explicit manual user selection. (verification: unit, renderer)
- AC2 — Persisted preferences (`feature.agent.diff_pane.*`) and bounded persist cache (`ui.agent.diff_pane.*`) restore diff style, word wrap, tree position, tree width, per-workspace tree pin state, filter toggles, auto-collapse setting, per-session selected scope, search query, and per-scope reviewed files across session switches, panel remounts, and restarts. (verification: unit, renderer)
- AC3 — Branch comparison scopes display a single unambiguous inline header control (`triggerLabel` in the scope picker + adjacent `scopeAdornment` base-ref picker without duplicate comparison prefix text) while keeping `@cherrystudio/protocol/ui/diff` free of VCS/forge terms. (verification: unit, renderer)
- AC4 — `DiffReviewPanel` matches `ArtifactPane` layout and controls with the `List` tree toggle following `tree_position` (`left` / `right`), `ResizablePanelGroup` (`180px..480px`, `preserve-pixel-size`), `672px` wide breakpoint, and `MoreHorizontal` / workbench `renderHeaderMenu` settings menu. (verification: renderer, Electron)
- AC5 — One canonical filter pipeline (`searchQuery`, `hideTests`, `hideIgnored`, `hideGenerated`, `hideReviewed`) drives `DiffFileTree`, `DiffFileSection` list, scroll-spy, and counters identically, hides gitignored files in session scopes by default via batched `classifyIgnoredPaths` with workspace `.gitignore` fallback, and shows a filtered-empty reset state when all files are hidden. (verification: unit, renderer)
- AC6 — Per-section reviewed toggles persist `{ contentDigest, reviewedAt }`, update progress counts and tree indicators, auto-collapse reviewed sections when enabled, and automatically invalidate reviewed status and re-expand the section when file content changes even if `+additions`/`-deletions` counts are unchanged. (verification: unit, renderer)
- AC7 — VCS `listScopes` runs primary checks in parallel with history deferred to `listHistoryScopes`, VCS `readFileDiff` avoids per-file unfiltered full-repo `git diff --name-status` and `git status` scans, and host `DiffFileCache` caches both built-in and plugin diffs with ≤ 4 concurrent in-flight `loadFileDiff` requests. (verification: unit, renderer)
- AC8 — Collapsed/reviewed sections unmount `<StyledDiffView>`, offscreen sections outside overscan dehydrate into height-preserving placeholders without using `content-visibility: auto` while pinning active comment drafts, and scroll-spy avoids per-frame full-list `getBoundingClientRect()` loops. (verification: renderer, Electron)
- AC9 — Oversized or malformed persisted review-state records recover cleanly with deterministic LRU eviction bounds, and disabling `plugins/vcs` leaves host session diffs, filtering, layout alignment, and reviewed tracking functioning without errors. (verification: unit, renderer)

## Risks

- **Height drift during offscreen dehydration**: If a dehydrated section's content changes (for example, switching between `unified` and `split` or toggling `word_wrap`) while offscreen, its stored height estimate becomes stale until re-hydrated. Mitigation: invalidate stored heights when `diffStyle`, `word_wrap`, or container width changes, and re-measure on re-hydration.
- **Unstaged working-tree `contentDigest` cost on large files**: Computing a full SHA hash on very large modified working-tree files during `readDiffSummary` could add I/O latency. Mitigation: use `git diff --raw -z` blob OIDs when non-zero, and for zero-OID unstaged/untracked entries combine size + mtime + bounded prefix/tail or size-capped content hash (falling back to `size:mtimeMs` above `MAX_UNTRACKED_STAT_BYTES`).
- **Stale server-side revision hint race in `readFileDiff`**: If a file is renamed or deleted on disk between `listFiles` and `loadFileDiff`, a path-scoped git command using stale hints could return empty output or fail. Mitigation: validate non-empty patch or fallback once to full status resolution on miss before surfacing `NOT_FOUND`.
- **Workbench header density on narrow right panes**: Adding inline `scopeAdornment`, a filter button, reviewed progress, and settings menu could crowd narrow panes (`< 460px`). Mitigation: collapse secondary controls cleanly into the `MoreHorizontal` / filter popovers in compact header mode while keeping scope switching and tree toggle always reachable.
