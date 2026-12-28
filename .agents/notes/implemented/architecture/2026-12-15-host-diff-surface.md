# Agent Note: Host diff surface, DiffSourceProvider contract, and turn-scoped review

Status: implemented

English | [中文](2026-12-15-host-diff-surface.zh.md)

## Problem

Cherry Studio currently renders diffs through `@pierre/diffs` in inline tool cards ([AgentFileDiffRenderer.tsx](../../../../src/renderer/components/chat/messages/tools/agent/AgentFileDiffRenderer.tsx)) while [FileEditor.tsx](../../../../src/renderer/components/FileEditor.tsx) runs its own separate Pierre worker pool and theme sync. Meanwhile, [Git and GitHub plugins](../feature/2026-12-03-git-github-plugins.md) planned for each domain plugin (`plugins/vcs`, `plugins/github`) to register an entire standalone right panel (`agentRightPanelSlot`) and bundle `@pierre/diffs` directly.

Leaving diff rendering and the right-panel review shell inside domain plugins causes four concrete problems:

- **Duplicate heavy runtime and fragmented UX**: each plugin would create its own `@pierre/diffs` dependency, highlighting worker lifecycle, and dark-mode synchronization instead of sharing host code-style preferences, keyboard shortcuts, line-comment composer insertion, and AST worker pools.
- **No non-VCS turn or workspace review**: when a session runs in a plain workspace directory or when VCS plugins are disabled, users have no unified `Changes` panel or message-end turn summary to review all files edited across tools in that turn or session.
- **Blocking turn completion**: coupling message-end diff summaries to synchronous Git checkpoint capture delays turn completion in large repositories, whereas in-memory aggregation from edited tool calls finishes immediately and lets asynchronous VCS snapshots augment results afterward.
- **Repeated UI chrome across sources**: local working-tree diffs, turn checkpoints, and remote Pull Request diffs all share the same scope-switching, compacted file tree, lazy diff loading, and line-comment review UX.

This note partially supersedes [Git and GitHub plugins](../feature/2026-12-03-git-github-plugins.md) for diff rendering, the right-panel diff review container, and `agentDiffSourcePoint` ownership, and builds on [Pierre code surfaces](2026-10-24-pierre-code-surfaces.md) and [module boundaries](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md). Backend `VcsProvider`/`CodeHostingProvider` contracts, worktree provisioning, asynchronous background checkpoints, and write/PR workflows remain owned by [Git and GitHub plugins](../feature/2026-12-03-git-github-plugins.md).

## Decision

### 1. Strict Host vs. Plugin split

| Concern | Owner | Mechanism |
| --- | --- | --- |
| Single `@pierre/diffs` adapter (`StyledDiffView`) & ref-counted `PierreWorkerPoolProvider` | **Host** (`src/renderer/components/diff/`) | Consumes `useCodeStyle()` and `CHERRY_CODE_THEME`; Oxlint blocks direct `@pierre/diffs` imports everywhere else in `plugins/*` and `src/renderer/`. |
| Host right-panel container `DiffReviewPanel` (`CHANGES_PANE_ID = 'changes'`) | **Host** ([AgentRightPane.tsx](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx)) | Merges built-in session scopes with plugin scopes from `agentDiffSourcePoint`, manages compacted file tree, lazy per-file diff fetching, split/unified & wrap toggles, and composer line comments. |
| Non-VCS turn & tool-call diff aggregation | **Host** (`src/renderer/pages/agents/diff/`) | Aggregates per-turn `edit` / `multi_edit` / `write` tool calls along [agentTimeline.ts](../../../../src/renderer/pages/agents/messages/agentTimeline.ts) run boundaries purely in memory with zero filesystem/CLI I/O during turn settlement; optional on-demand `loadFileContents` in `DiffReviewPanel` (only when inspecting a file) reconstructs full file contents strictly from recorded edits (`null` on divergence/ambiguity) for context expansion and exact file-line coordinates. |
| Domain diff scopes & external VCS/forge operations | **Plugins** (`plugins/*`) | Register via `agentDiffSourcePoint` in `@cherrystudio/plugin-sdk/ui/agent` (`listScopes`, `listFiles`, `loadFileDiff`, optional `loadFileContents`, `subscribe`, and error-isolated `headerActions`/`fileActions`). |

### 2. Domain-neutral protocol and SDK contracts

1. Add zero-runtime, type-only `packages/protocol/src/ui/diff.ts` (`@cherrystudio/protocol/ui/diff`) defining `DiffFileChangeKind`, domain-neutral `DiffScopeKind` (`'turn' | 'tool-call' | 'workspace' | 'comparison' | 'snapshot' | 'external'`, zero VCS/forge terms), `DiffScopeGroup`, `DiffScopeDescriptor`, `DiffFileSummary`, `DiffFileHunk` (carrying optional 1-based `oldStartLine` and `newStartLine` when known from the source, such as unified-diff `@@` headers or full-file `write`), discriminated `DiffFileContent` (`'patch' | 'hunks'`), `DiffFileFullContents`, and `DiffReviewTarget` (`'scope' | 'turn' | 'tool-call'`). Protocol files keep zero VCS/forge-specific names so boundary leak tests continue to enforce domain neutrality.
2. Extend [plugin-sdk agent UI](../../../../packages/plugin-sdk/src/ui/agent/index.ts) (`@cherrystudio/plugin-sdk/ui/agent`) with `agentDiffSourcePoint` (`AgentDiffSourceContribution`, `AgentDiffSourceContext`, `AgentDiffHeaderActionProps`, `AgentDiffFileActionProps`) and add `openDiffReview(target?: DiffReviewTarget)` to `AgentSessionActions`.

### 3. Unified Pierre foundation & lint enforcement

1. Extract `PierreWorkerPoolProvider` (`src/renderer/components/diff/PierreWorkerPoolProvider.tsx`) owning the shared module worker pool (`@renderer/workers/fileEditor.worker.ts`) and active theme sync, and migrate [FileEditor.tsx](../../../../src/renderer/components/FileEditor.tsx) onto it.
2. Introduce `StyledDiffView` (`src/renderer/components/diff/StyledDiffView.tsx`) supporting unified `'patch'`, full-file `'contents'`, raw `DiffFileHunk[]` (`'hunks'`), or `FileDiffMetadata` (`'file-diff'`) with optional `expandUnchanged` / `loadDiffFiles` context expansion and inline `FileCommentBox` gutter comments. When true file coordinates are proven (`'patch'`, `'contents'`, `'file-diff'`, or `'hunks'` carrying valid `oldStartLine`/`newStartLine`), `StyledDiffView` preserves real 1-based file line numbers and emits `{ coordinateSpace: 'file', side, startLine, endLine, lines, comment }`; on offset-less snippet hunks, it hides relative line numbers and emits `{ coordinateSpace: 'excerpt', side, lines, comment }` so snippet offsets are never misrepresented as file line 1.
3. Refactor [AgentFileDiffRenderer.tsx](../../../../src/renderer/components/chat/messages/tools/agent/AgentFileDiffRenderer.tsx) onto `StyledDiffView` while preserving dynamic `lazy()` loading behind `AgentFileDiffView.tsx`.
4. Extend [import-boundaries.mjs](../../../../scripts/lint/import-boundaries.mjs) so `plugins/**/*` and renderer modules outside the approved Pierre adapter allowlist cannot import `@pierre/diffs` directly.

### 4. Built-in turn/tool scopes, message-end summary, and host `Changes` panel

1. Pure model `agentTurnDiffModel.ts` derives per-turn and per-tool-call diffs strictly from completed/running non-failed file edit tool calls without touching disk or external tools during aggregation, preserves 1-based `oldStartLine`/`newStartLine` offsets when harness payloads supply them (unified-diff `@@` headers or full-file `write`, leaving offset-less `Edit`/`MultiEdit` snippets without fabricated coordinates), and exposes them via `createBuiltInSessionDiffSource(...)` using the same `AgentDiffSourceContribution` interface plugins implement. When inspecting a file in `DiffReviewPanel`, optional on-demand `loadFileContents` may reconstruct pre/post full file contents strictly backwards from the workspace file (returning `null` on ambiguity or divergence).
2. Completed assistant run boundaries in `AgentChat` render a compact, non-blocking message-end summary strip (`AgentTurnDiffBar`) listing changed file count, `+additions -deletions`, collapsible file list, and direct **Review** jump to `openDiffReview({ kind: 'turn', turnId })`. Inline edit tools provide an `"Open in diff panel"` trigger scoped to `{ kind: 'tool-call', toolCallId, filePath }`.
3. `LazyDiffReviewPanel` loads `DiffReviewPanel` on demand inside `AgentRightPane` (`'changes'`). When all diff plugins are disabled, host tool diffs, turn summaries, and the `Changes` panel continue functioning cleanly; when plugins register `agentDiffSourcePoint`, their scopes and error-isolated `headerActions` / `fileActions` compose seamlessly inside the same panel. Composer comments route through `AgentRightPane` (`selectionReferenceToken.ts`): `'file'` comments emit `LineCommentReference` (`path:line`), while `'excerpt'` comments emit `ExcerptCommentReference` carrying the file path, fenced code excerpt, and comment without fabricated `:line` or `L1` coordinates.

### Choose who owns rendering and data

As with the [Agent client](2026-12-17-agent-plugin-client.md), decide who controls the page and then who supplies the data.

| Page intent | Agent | Diff |
|---|---|---|
| Use the full host experience | Mount `AgentChatSlot` | Open the host `DiffReviewPanel` |
| Keep a custom layout | Mount `AgentConversation` for an existing session | Mount `PluginDiffView` below a plugin toolbar |
| Organize data independently | Submit or cancel work with `api.agent.turns` | Build file lists and statistics from public diff data |
| Contribute to the host | Register a session slot or turn hook | Register a source with `agentDiffSourcePoint` |

For example, Git can control target branch, staging, commits and turn selection. The host renders file content and shares themes, selection, annotations and workers. Disabling the plugin removes its contributions while the host can still display tool-call diffs.

## Alternatives considered

- **Keep `@pierre/diffs` and `GitDiffPanel` inside `plugins/vcs` and `plugins/github`**: rejected because it duplicates heavy diff workers and theme listeners across packages, yields inconsistent diff UX between workspace changes and PRs, and provides no right-panel or turn-scoped diff experience in non-Git workspaces.
- **Capture message-end turn diffs only from synchronous Git checkpoints**: rejected because synchronous repository indexing delays turn completion on large workspaces and leaves non-Git folders empty; combining immediate in-memory host aggregation with optional background VCS augmentation in later layers avoids blocking turns.
- **Put VCS/forge-specific scope names inside `@cherrystudio/protocol/ui/diff`**: rejected because protocol must remain domain-neutral so host code and SDK contracts never leak concrete plugin vocabulary.

## Verification

- AC1 — `src/renderer/components/diff/PierreWorkerPoolProvider.tsx` and `src/renderer/components/diff/StyledDiffView.tsx` back `src/renderer/components/FileEditor.tsx`, `src/renderer/components/chat/messages/tools/agent/AgentFileDiffRenderer.tsx`, and `src/renderer/components/diff/DiffReviewPanel.tsx`, while `scripts/lint/highlight-boundary.mjs` and `scripts/lint/import-boundaries.mjs` restrict direct `@pierre/diffs` imports; covered by `src/renderer/components/diff/__tests__/StyledDiffView.test.tsx` and `src/renderer/components/diff/__tests__/StyledDiffView.gutter.test.tsx`.
- AC2 — `packages/protocol/src/ui/diff.ts` and `packages/plugin-sdk/src/ui/agent/index.ts` export domain-neutral diff source contracts (`agentDiffSourcePoint`, `openDiffReview`, `DiffScopeKind`, `DiffFileHunk`); covered by `packages/protocol/tests/boundary/dependencies.test.ts` and `packages/plugin-sdk/tests/unit/sdk.test.ts`.
- AC3 — `src/renderer/pages/agents/diff/agentTurnDiffModel.ts` derives turn and tool-call diff summaries in memory from canonical and legacy edit/write tool calls with on-demand `loadFileContents`; covered by `src/renderer/pages/agents/diff/__tests__/agentTurnDiffModel.test.ts`.
- AC4 — `src/renderer/components/diff/DiffReviewPanel.tsx`, `src/renderer/components/diff/DiffFileTree.tsx`, and `src/renderer/components/diff/diffFileTreeModel.ts` merge built-in and plugin scopes with coordinate-provenance composer comments; covered by `src/renderer/components/diff/__tests__/DiffReviewPanel.test.tsx`, `src/renderer/components/diff/__tests__/diffFileTreeModel.test.ts`, and `src/renderer/pages/agents/components/AgentRightPane/__tests__/AgentRightPane.test.tsx`.
- AC5 — `src/renderer/pages/agents/diff/useSessionChanges.ts` and `src/renderer/components/diff/DiffReviewPanel.tsx` open tool-call and turn scopes directly in `AgentRightPane` without blocking turn settlement; covered by `src/renderer/components/diff/__tests__/DiffReviewPanel.test.tsx` and `src/renderer/pages/agents/diff/__tests__/agentTurnDiffModel.test.ts`.
- AC6 — `src/renderer/components/diff/LazyDiffReviewPanel.tsx` and `src/renderer/components/diff/LazyPluginDiffView.tsx` keep `@pierre/diffs` behind dynamic `lazy()` boundaries; verified by `src/renderer/components/chat/messages/tools/__tests__/toolRenderBoundary.test.ts`.
- AC7 — `src/renderer/components/diff/usePluginDiffSources.ts` and `src/renderer/components/diff/DiffReviewPanel.tsx` keep host diffs functional when diff plugins are disabled and compose registered plugin sources dynamically; covered by `src/renderer/components/diff/__tests__/DiffReviewPanel.test.tsx` and `src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx`.
- AC8 — Bilingual Agent Note pairing, lint boundaries (`scripts/lint/import-boundaries.mjs`), and diff test suites (`src/renderer/components/diff/__tests__/`, `src/renderer/pages/agents/diff/__tests__/`) cover the shipped foundation.
- AC9 — `src/renderer/components/plugins/versionControl/addVersionControls.tsx` and `plugins/github/src/ui/GitHubPrCodeTab.tsx` contribute via `agentDiffSourcePoint` and compose `PluginDiffView` (`src/renderer/components/diff/LazyPluginDiffView.tsx`) without importing `@pierre/diffs` directly; covered by `plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx` and `src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx`.

## Consequences

- **Nested or multi-instance Pierre worker pools**: `FileEditor` and `DiffReviewPanel` could accidentally spawn redundant pools if mounted together; `PierreWorkerPoolProvider` must detect an existing ancestor pool (`useWorkerPool()`) or share one ref-counted pool per renderer window.
- **Line-count parity vs. full VCS diffs**: in-memory aggregation covers explicit `edit` / `multi_edit` / `write` tool calls and cannot detect edits made indirectly via arbitrary shell commands; follow-up `plugins/vcs` integration must present asynchronous repository snapshots as supplemental/authoritative VCS scopes without blocking message completion.
- **Oxlint flat-config rule precedence**: adding a second `no-restricted-imports` override targeting `src/renderer/**/*.{ts,tsx}` can overwrite earlier renderer import restrictions unless merged cleanly with existing `import-boundaries.mjs` rules.
