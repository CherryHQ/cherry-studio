# Agent Note: Progressive loading and unified detail layout for GitHub PR and Issue views

Status: implemented

English | [中文](2027-01-01-github-pr-issue-progressive-detail.zh.md)

## Problem

Opening a GitHub Pull Request or Issue in Cherry Studio previously suffered from four coupled latency and UX bottlenecks:

1. **All-or-nothing detail loading blocked first paint.** Opening the session PR panel (`route === 'detail'`) held the WebView on a single generic `<Skeleton>` until `readPage` finished auth probes, a monolithic GraphQL detail query (comments, review threads, all changed-file pages, and up to 10 pages of CI check contexts), and a full unified PR diff download plus server-side diff parsing—even though the user landed on Overview. PR Inbox and Issues also paid redundant auth waterfalls before list and detail queries began.
2. **Every read RPC paid repeated CLI auth/credential subprocess overhead.** Host read queries forced `identify(..., refresh = true)` before and after execution, and the GitHub plugin ignored `refresh`, repeatedly spawning `gh --version`, `gh auth status`, and `gh auth token`. Splitting detail data into concurrent per-section fetches without read-path identity caching would have amplified subprocess overhead.
3. **Artifacts refetched and flashed on unrelated interactions.** Switching tabs inside `<Activity>`, receiving the host's 60-second page invalidation heartbeat, or posting an unrelated PR comment cleared `verifiedKey` and replaced already-rendered PR artifacts with a loading state.
4. **Fragmented, unfocused layout with nested cards and split code/review surfaces.** The PR detail panel and PR Inbox maintained divergent 5-tab layouts (`Overview`, `Checks`, `Reviews`, `Code`, `Artifacts`), duplicated CI status across three regions, nested bordered cards inside tinted cards, omitted `commits` and body-less review decisions from the activity timeline, rendered a hand-rolled `PinnedChanges.tsx` diff viewer in the sidebar, and omitted pushing anchored `reviewThreads` into `PatchDiff` annotations.

## Current behavior and evidence

- **Overlapping decisions reconciled by this implementation:**
  - [Git and GitHub plugins](2026-12-03-git-github-plugins.md) — partial replacement: replaces the 5-tab PR right panel layout (including the dedicated Checks tab and Review tab) with a unified `Overview | Code | Artifacts` structure, hover-only CI presentation, single-rail timeline, and merged code-and-review tab while preserving GitHub auth isolation, write checks, PR creation, and Agent handoff boundaries.
  - [Host diff surface](../architecture/2026-12-15-host-diff-surface.md) — still valid and extended: preserves host ownership of `StyledDiffView` / `DiffReviewPanel` and plugin usage of `@cherrystudio/ui/diff` `PatchDiff` (zero direct `@pierre/diffs` imports in `plugins/github`), extending `PatchDiff` options, visual chrome parity, and automatic `shiki-js` + Cherry TextMate theme fallback when plugin WebView CSP blocks WebAssembly.
  - [Read GitHub PR artifacts](2026-12-26-github-pr-artifacts.md) — still valid with refinement: preserves credential-scoped caching, lazy loading, 2-minute freshness, explicit refresh, HTML sandbox CSP, and partial-failure handling while keeping verified visible snapshots across tab switches and unrelated invalidations (SWR).
  - [External plugin UI in host slots and WebViews](../architecture/2026-12-27-plugin-ui-surfaces.md) — still valid: preserves isolated WebView execution, server-validated `quote` approval flow into the live composer, and account/credential revocation semantics.
  - [Server query contract](../architecture/2026-12-30-github-server-queries.md) — still valid and extended: preserves `ctx.query` ownership, per-resource invalidation, and scoped page subscriptions across sliced PR/Issue detail queries (`pr.overview`, `pr.timeline`, `pr.checks`, `pr.files`, `issues.overview`, `issues.comments`).
  - [Official plugin page entry](../simplification/2026-12-30-official-plugin-page-entry.md) — still valid: single `apps/index.html` entry and route switching remain unchanged.

## Bounded context and domain model

| Concept | Identity and lifetime | Responsibility |
| --- | --- | --- |
| PR Seed Projection | `(host, owner, repo, number)` peeked synchronously from server `ctx.query` cache (`detail`) or active list item (`inbox`) | Renders the page shell, Hero title, state, branch names, diff totals, and labels at 0 ms without blocking on network calls. |
| PR Core Overview Slice (`pr.overview`) | `(host, identity, owner, repo, number, 'overview')` in `ctx.query` | Supplies authoritative PR metadata, permissions, mergeability, `baseRefOid`/`headRefOid`, description `body`, reviewers, labels, aggregate CI rollup counts (no pagination), and tab counts. |
| PR Timeline Slice (`pr.timeline`) | `(host, identity, owner, repo, number, 'timeline')` in `ctx.query` | Supplies `commits`, `reviews` (including body-less approvals/requests), `comments`, and `reviewThreads` for the single-rail activity timeline and inline diff annotations. |
| PR Checks Slice (`pr.checks`) | `(host, identity, owner, repo, number, 'checks')` in `ctx.query` | Lazily loads detailed check runs, commit statuses, and pagination only when the user hovers/focuses/clicks the CI popover. |
| PR Code & Review Slice (`inbox.diff` + `pr.files`) | `(host, identity, owner, repo, number, revision)` in `ctx.query` | Lazily loads unified diff patches and paginated `files` (`viewerViewedState`) only when the user opens the `Code` tab. |
| Page-Scoped Comparison Snapshot | Per-page closure map `(owner, repo, number) -> ReviewComparison` inside `pages.ts` | Binds the server-parsed diff lines (`reviewFiles`) loaded by `inbox.diff` to the active page model so `quoteReview` validates line ranges and optional comment text without forcing diff preload during `readPage`. |
| Hover CI Entry | Single status-card row (`GitHubPrChecksHoverRow`) inside `Overview` with hover/focus/click popover | Serves as the sole CI surface in PR detail (no separate `Checks` tab, no duplicate header pill or overview section). |
| Dual-Target Inline Code Comment | `GitHubPrInlineComposer` anchored to `(path, side, startLine, line, commitOid)` inside `PatchDiff` | Offers two explicit actions from one host-styled inline box: send excerpt + optional comment to the host chat composer (`quote`) or submit to GitHub (single comment or pending review draft). |
| Issue Overview & Comments Slices (`issues.overview`, `issues.comments`) | `(host, identity, owner, repo, number, 'overview' \| 'comments', cursor?)` in `ctx.query` | Separates issue metadata + body from paginated comments, skipping extra comment fetches when `commentsCount === 0` or inline-eligible (`<= 15`). |
| Artifacts SWR View State | `(credential, host, owner, repo, number, headRefOid)` in `GitHubPrArtifactsTab` | Preserves verified rendered reports across tab switches and background revalidation; clears only on credential mismatch, revision change, or PR switch. |

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| Main host ([SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts), [PageActions.ts](../../../../src/main/services/plugins/PageActions.ts)) | Passes `refresh = false` on read-only `queryPage` identity checks while keeping `refresh = true` on `decide`/`invoke` writes; enforces `quote` approval and session composer delivery. |
| `@cherrystudio/ui/diff` ([diff.tsx](../../../../packages/ui/src/diff.tsx)) | Owns shared `PatchDiff` rendering, theme tokens, gutter utility styling, `formatUnmodifiedLines` / `fontSize` / `lineHeight` / `diffIndicators` parity with host [StyledDiffView.tsx](../../../../src/renderer/components/diff/StyledDiffView.tsx), and CSP-safe `shiki-js` fallback with a matching Cherry TextMate theme when WebAssembly is blocked. |
| GitHub Server ([surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx), [pages.ts](../../../../plugins/github/src/server/pages.ts), [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts), [githubQueries.ts](../../../../plugins/github/src/server/githubQueries.ts), [reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts)) | Owns identity/auth caching, sliced GraphQL loaders, per-slice `ctx.query` invalidation, synchronous seed peeking, page-scoped `comparisons` binding for `quoteReview` (with optional comment text), and `detail`-route access control in [pageCalls.ts](../../../../plugins/github/src/pageCalls.ts). |
| GitHub WebView UI (`plugins/github/src/ui/`) | Owns shared [GitHubPrDetailView.tsx](../../../../plugins/github/src/ui/GitHubPrDetailView.tsx) (consumed by both [GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) and [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx)), [GitHubPrStatusCard.tsx](../../../../plugins/github/src/ui/GitHubPrStatusCard.tsx), [GitHubPrChecksPopover.tsx](../../../../plugins/github/src/ui/GitHubPrChecksPopover.tsx), [GitHubPrTimeline.tsx](../../../../plugins/github/src/ui/GitHubPrTimeline.tsx), [GitHubPrCodeTab.tsx](../../../../plugins/github/src/ui/GitHubPrCodeTab.tsx), [GitHubPrArtifactsTab.tsx](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx), and aligned [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx). |

## Invariants

1. **No blocking diff or paginated side-data in `readPage`.** Opening `route === 'detail'` returns immediately with seed metadata and never fetches unified diffs, paginated file lists, paginated check contexts, or PR artifacts before rendering the page shell.
2. **Read-path identity checks stay warm; writes always verify live identity.** Read-only `queryPage` calls pass `refresh = false` to `identity()` and reuse bounded auth/version caches; every write action (`decide` / `invoke`) and explicit refresh validates live account/credential state (`refresh = true`).
3. **Server-verified quote boundary remains intact.** `quoteReview` validates `(file, side, start, end)` strictly against the server-parsed `ReviewComparison` recorded in the current page's closure when `inbox.diff` ran, and bounds optional `comment` length so the combined preview never exceeds `pageActionPreviewLimit`.
4. **CI has exactly one hover surface and no standalone tab.** Neither `GitHubPrRightPanel` nor `GitHubPrInboxPage` renders a dedicated `Checks` tab or duplicate CI summaries; CI status lives solely on `GitHubPrStatusCard`'s `GitHubPrChecksHoverRow` and reveals details on hover/focus/click popover.
5. **Artifacts never leak across credentials and never flash on idle triggers.** Switching tabs, receiving the 60-second heartbeat, or mutating PR comments preserves a verified artifact snapshot for the same `(credential, host, owner, repo, number, headRefOid)`. Credential or revision changes immediately hide the stale snapshot until verified.
6. **Zero direct `@pierre/diffs` imports in `plugins/github` and visual parity with host diff.** All PR diff views (`detail` and `inbox`) render through `@cherrystudio/ui/diff` `PatchDiff` inside flat `border-b` file sections matching host [DiffFileSection.tsx](../../../../src/renderer/components/diff/DiffFileSection.tsx); `PinnedChanges.tsx` has been removed.
7. **Every anchored review thread renders inline in `Code` and stays synchronized with `Timeline`.** Threads whose `(path, line, side)` match a visible file diff render as `PatchDiff` line annotations via `GitHubPrInlineThread`; unanchored/outdated threads appear in the collapsible out-of-diff banner; clicking a thread link in `Timeline` switches to `Code` and reveals that file/line.
8. **Dual-target inline comment respects session scope and Pierre portal isolation.** `GitHubPrInlineComposer` owns its own textarea and submission state inside Pierre's React portal so typing updates button states immediately; `Send to input` validates via server `quoteReview` into the live session composer in `detail` (clipboard quote fallback in `inbox`), while `Send to GitHub` submits a single inline comment or adds to `reviewDraftStore`.
9. **Flat single-layer card hierarchy.** The overview status decision card is a single rounded container; timeline commits and body-less reviews render as borderless compact rows; comment/review bodies and inline threads use at most one clean surface boundary.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Open["Open PR detail or select PR in Inbox"] --> Seed["Layer 0: 0ms shell and Hero header from seed"]
  Seed --> Core["Layer 1: fetch pr.overview"]
  Seed --> Timeline["Layer 2a: parallel fetch pr.timeline"]
  Core --> StatusCard["Render status decision card, description, and action bar"]
  Timeline --> Rail["Render single-rail timeline: commits, reviews, and comments"]
  StatusCard -->|Hover or click CI row| Checks["Layer 2b: lazy fetch pr.checks"]
  Checks --> Popover["Show check list, log viewer, and Agent autofix"]
  StatusCard -->|Switch to Code tab| CodeLoad["Layer 2c: parallel fetch inbox.diff and pr.files"]
  CodeLoad --> BindCmp["Server caches parsed ReviewComparison in page closure"]
  BindCmp --> DiffUI["Render host-aligned PatchDiff and inline reviewThreads"]
  DiffUI -->|Click gutter +| Box["Dual-button inline comment box"]
  Box -->|Send to input| Quote["Server quoteReview validates snapshot and optional comment"]
  Box -->|Send to GitHub| Submit["Submit single review comment or add to reviewDraftStore"]
  StatusCard -->|Switch to Artifacts tab| Art["Layer 2d: SWR fetch pr.artifacts"]
  Art -->|Tab switch or 60s tick| Keep["Keep verified snapshot visible; revalidate silently"]
```

| Failure or edge case | Owner response | Recovery |
| --- | --- | --- |
| `pr.overview` fails while seed is visible | Keep Hero header rendered; show inline retry banner inside the status/description area without collapsing the page shell. | User clicks Retry to re-fetch `pr.overview` (and affected slices). |
| `pr.timeline` fails while `pr.overview` succeeded | Status decision card, description, merge/review actions, and `Code` tab remain fully usable; timeline area shows scoped error + retry. | Scoped retry re-fetches only `pr.timeline`. |
| `pr.checks` fails or truncates inside CI hover popover | Status card keeps aggregate rollup counts/progress bar from `pr.overview`; popover shows partial results or retry + external link to GitHub Actions. | User retries inside popover or opens GitHub Actions externally. |
| `inbox.diff` has not loaded or PR head advanced before `Send to input` | Server `quoteReview` rejects missing or mismatched `headRefOid` comparison; UI prompts refresh of the `Code` tab without silently shifting line numbers. | Reloading `Code` binds the fresh `ReviewComparison` for the new `headRefOid`. |
| `Send to GitHub` single comment or review fails | Preserve the user's draft text in `GitHubPrInlineComposer` (or `reviewDraftStore`) and surface the error toast. | User edits or retries without losing drafted feedback. |
| Active `gh` CLI credential changes while viewing `Artifacts` | Credential probe returns `PR_ARTIFACT_CREDENTIAL_CHANGED`; UI immediately hides the prior account's reports and prompts refresh/re-auth. | Explicit refresh or page revalidation loads under the new credential. |
| Plugin WebView CSP blocks WebAssembly | `PatchDiff` detects `!canUseWASM()` and selects `shiki-js` with the registered Cherry TextMate CSS-variable theme. | Full syntax-highlighted diffs, inline annotations, and gutter controls render with zero CSP errors. |
| Issue has 0 comments or >100 comments | `issues.overview` skips `issues.comments` when `commentsCount === 0` (or embeds `<= 15`); long discussions render body immediately and paginate `issues.comments` via cursor. | Clicking Load More fetches the next cursor page without re-fetching issue body. |

## Falsifiable assumptions and revisit conditions

- **Four PR slices (`overview`, `timeline`, `checks`, `files`+`diff`) balance perceived speed against `gh` subprocess overhead.** Our 6-round alternating benchmark on a 115-file / 110-check PR shows first paint drops from 943.7 ms to 155.8 ms (−83.5%), Overview ready drops to 260.2 ms (−72.4%), and Overview + Timeline ready drops to 285.4 ms (−69.8%) with `gh` subprocess count falling from 9 to 5 (3 before first paint). Revisit slice boundaries if Windows cold-process startup overhead on tiny PRs makes parallel `overview` + `timeline` slower than an inline small-PR query.
- **Hover-triggered CI popover with click-to-pin covers log inspection and Agent Autofix.** Revisit if users with 50+ failing checks routinely need full-pane log search or multi-job comparison inside Cherry rather than inside a pinned popover or external GitHub Actions link.
- **Read-only `identify(signal, false)` with 30s auth cache does not mask real account switches.** Revisit if CLI account switching mid-read produces stale UI beyond one refresh cycle; write paths always enforce `refresh = true`, and explicit Refresh / viewer mismatch invalidates immediately.

## Alternatives considered

1. **Adopt an automatic skeleton library (`boneyard-js` or `react-zero-skeleton`).** Rejected because `boneyard-js` requires headless Playwright DOM capture across arbitrary resizable sidebar widths inside an isolated Electron protocol, while runtime Fiber/DOM skeleton libraries add bundle weight and React 19 maintenance risk for content-heavy Markdown/timeline sections that only need local `@cherrystudio/ui` `<Skeleton>` placeholders.
2. **Keep diff preloading in `detail` `readPage` for `quoteReview`.** Rejected because fetching and parsing up to 512 KiB of unified diff before rendering Overview was the single largest blocker on opening the PR panel; moving comparison storage into `pages.ts` page-scoped state preserves identical server-side verification while making `Code` lazy.
3. **Keep a dedicated `Checks` tab alongside the status-card CI row.** Rejected because maintaining CI status in three places diluted visual hierarchy and encouraged eager check pagination; a single hover/pin popover anchored to `GitHubPrStatusCard` keeps the top bar clean (`Overview | Code | Artifacts`) and fetches check details on demand.
4. **Split PR detail into fine-grained per-widget queries without fixing `SurfacePublication` read revalidation.** Rejected because every `queryPage` previously triggered two `identify(refresh = true)` passes (`gh --version` + `gh auth status` + `gh auth token`), which would have multiplied subprocess spawns.
5. **Keep separate `PinnedChanges.tsx` for the sidebar and `GitHubPrCodeTab.tsx` for Inbox.** Rejected because it duplicated diff UX, left the sidebar without syntax highlighting or inline review threads, and broke visual parity with the host diff panel.

## Decision

The change ships across three stacked layers:

1. **Layer 1 (PR #31569 — read-path auth caching and Artifacts SWR):**
   - [SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts) passes `refresh = false` to `identify` on read-only `queryPage` calls while retaining `refresh = true` on write approvals (`decide`/`invoke`) and explicit refreshes.
   - [surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx) and [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts) honor `refresh` on `identity()`, memoize `gh --version` per resolved binary, cache `readArtifactCredential` for 30 s with immediate invalidation on credential mismatch, and avoid redundant initial `auth.status` waterfalls in [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) and [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx).
   - [GitHubPrArtifactsTab.tsx](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx) preserves verified rendered reports across `<Activity>` tab switches, 60 s heartbeats, and unrelated PR comment mutations while clearing immediately on credential or `headRefOid` changes.
2. **Layer 2 (PR #31574 — backend slicing, instant `detail` shell, and page-scoped `quoteReview`):**
   - [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts), [githubQueries.ts](../../../../plugins/github/src/server/githubQueries.ts), [rpcContract.ts](../../../../plugins/github/src/server/rpcContract.ts), [pageContract.ts](../../../../plugins/github/src/server/pageContract.ts), and [pageCalls.ts](../../../../plugins/github/src/pageCalls.ts) split monolithic detail reads into `pr.overview`, `pr.timeline`, `pr.checks`, `pr.files`, `issues.overview`, `issues.comments`, and non-blocking `agent.sessions`, and open `detail`-route access to diff, files, editComment, react, and setFileViewed guarded by `requestedItem`.
   - [surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx) returns `route === 'detail'` immediately with synchronous `peekPullRequestSeed` metadata; [pages.ts](../../../../plugins/github/src/server/pages.ts) stores page-scoped `ReviewComparison` snapshots when `inbox.diff` resolves; [reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts) and [review.ts](../../../../plugins/github/src/review.ts) extend `quoteReview` / `quotePreview` with optional bounded `comment`.
3. **Layer 3 (unified PR/Issue UI, hover-only CI, single-rail timeline, and host-aligned diff + review):**
   - [packages/ui/src/diff.tsx](../../../../packages/ui/src/diff.tsx) adds `diffIndicators`, `formatUnmodifiedLines`, `fontSize`, and `lineHeight` to `PatchDiff`, wraps gutter-enabled diffs in `@container`, and falls back via `canUseWASM()` to `shiki-js` with a registered Cherry TextMate CSS-variable theme so diffs render inside CSP-hardened plugin WebViews without WebAssembly.
   - [GitHubPrDetailView.tsx](../../../../plugins/github/src/ui/GitHubPrDetailView.tsx), [GitHubPrStatusCard.tsx](../../../../plugins/github/src/ui/GitHubPrStatusCard.tsx), [GitHubPrChecksPopover.tsx](../../../../plugins/github/src/ui/GitHubPrChecksPopover.tsx), and [GitHubPrTimeline.tsx](../../../../plugins/github/src/ui/GitHubPrTimeline.tsx) unify both [GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) and [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) around `Overview | Code | Artifacts`, a single flat status card with sole hover/focus/click CI popover, and a single-rail GitHub-style activity timeline.
   - [GitHubPrCodeTab.tsx](../../../../plugins/github/src/ui/GitHubPrCodeTab.tsx) replaces the removed `PinnedChanges.tsx` in both views, anchors inline `reviewThreads` via `GitHubPrInlineThread`, matches host `DiffFileSection` / `FileCommentBox` chrome, and mounts `GitHubPrInlineComposer` with `Send to input` and `Send to GitHub` (single comment + pending review dropdown).
   - [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx) aligns with the same compact top bar, 0 ms seed Hero header, 2-row metadata card, flat description, single-rail paginated comments timeline, and section-level `<Skeleton>` placeholders; all 18 `plugins/github/src/locales/*.json` catalogs are synced and verified.

## Compatibility and migration

- **Zero SQLite migrations and zero plugin manifest breaking changes:** All new slices reuse `ctx.query` and `pageContract` transport without altering database tables or plugin signing/manifest schemas.
- **Preserved legacy RPCs:** Existing `pr.detail` and `inbox.detail` RPCs remain available for MCP tools, agent context providers, and existing consumers.

## Consequences

- Opening the session PR panel no longer blocks on unified diff downloads, file pagination, or check pagination (median first paint drops by 83.5%, Overview ready by 72.4%, and `gh` subprocesses before first paint from 9 to 3 cold / 0 warm).
- Both PR detail surfaces share one `@container`-responsive UI and one `@cherrystudio/ui/diff` `PatchDiff` renderer, eliminating duplicated sidebar diff code (`PinnedChanges.tsx`) and fixing the missing inline review thread annotations.
- Falling back to `shiki-js` inside CSP-restricted plugin WebViews trades WASM syntax highlighting for pure-JS RegExp highlighting inside WebViews only; the host renderer continues to use `highlights` when `canUseWASM()` is true.
- `scripts/official-plugins/trialGh.mjs` accepts both anonymous and named GraphQL operations so the local packaged trial runner matches the sliced queries.

## Verification

- AC1 — `pnpm exec vitest run src/main/services/plugins/__tests__/SurfacePublication.test.ts plugins/github/src/server/__tests__/surfaces.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`: verifies read-only `queryPage` passes `refresh = false` while `decide`/`invoke` pass `refresh = true`, and Inbox/Issues skip redundant initial `auth.status` round-trips (PR #31569).
- AC2 — `pnpm exec vitest run plugins/github/src/ui/__tests__/GitHubPrRightPanel.test.tsx plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`: verifies `GitHubPrArtifactsTab` preserves verified snapshots across `<Activity>` tab switches, 60 s heartbeats, and unrelated comment mutations while clearing immediately on credential or `headRefOid` changes and re-fetching on explicit Refresh (PR #31569).
- AC3 — `pnpm exec vitest run plugins/github/src/server/__tests__/surfaces.test.ts plugins/github/src/server/__tests__/pages.test.ts plugins/github/src/server/__tests__/reviewDraft.test.ts`: verifies `detail` `readPage` returns immediately with synchronous `peekPullRequestSeed` without fetching diff/files/checks, and lazy `inbox.diff` binds page-scoped `ReviewComparison` for `quoteReview` (PR #31574).
- AC4 — `pnpm exec vitest run plugins/github/src/server/__tests__/githubAdapter.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx plugins/github/src/ui/__tests__/GitHubPrRightPanel.test.tsx`: verifies `pr.overview`, `pr.timeline`, `pr.checks`, `pr.files`, and `agent.sessions` resolve independently without blocking PR overview rendering (PR #31574).
- AC5 — `pnpm exec vitest run plugins/github/src/server/__tests__/githubAdapter.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`: verifies `issues.overview` renders immediately from list seed, skips `issues.comments` when `commentsCount === 0`, and paginates beyond 100 comments via cursor (PR #31574).
- AC6 — `pnpm exec vitest run plugins/github/src/ui/__tests__/GitHubPrChecksPopover.test.tsx plugins/github/tests/reviewPage.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`: verifies zero standalone `Checks` tab or duplicate CI pills/sections, single `GitHubPrChecksHoverRow` with progress bar, lazy `pr.checks` on hover/focus/click, log expansion, and `Autofix with Agent`.
- AC7 — `pnpm exec vitest run plugins/github/src/ui/__tests__/prReviewLogic.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`: verifies `buildActivityTimeline` and `GitHubPrTimeline` merge commits, reviews (including body-less approvals/requests), comments, and clickable review-thread jump links on one flat vertical rail.
- AC8 — `pnpm exec vitest run packages/ui/src/diff.test.tsx plugins/github/src/ui/__tests__/GitHubPrRightPanel.test.tsx plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx src/renderer/components/diff/__tests__/StyledDiffView.test.tsx src/renderer/components/diff/__tests__/StyledDiffView.gutter.test.tsx src/renderer/components/diff/__tests__/DiffReviewPanel.test.tsx`: verifies zero direct `@pierre/diffs` imports in `plugins/github`, removal of `PinnedChanges.tsx`, CSP-safe `PatchDiff` fallback, host-aligned flat `DiffFileSection` chrome, inline anchored `reviewThreads`, and orphan banner.
- AC9 — `node --import tsx .context/verification/github-pr-progressive-detail/verify-electron.mjs` against isolated `PluginTrial.app`: verified live in Electron that clicking a diff gutter `+` line opens the host-styled dual-button comment box, `Send to input` validates via `quoteReview` and inserts a live `.node-composerToken` into the session chat composer, and `Send to GitHub` submits a single inline comment via GraphQL `addPullRequestReview` after host confirmation.
- AC10 — `node --import tsx .context/verification/github-pr-progressive-detail/bench-before-after.mjs` (6 alternating rounds, baseline `ce29c8d35b16` vs Layer 3) and Electron light/dark captures across PR panel, PR Inbox, and Issues: first paint 943.7 ms -> 155.8 ms (−83.5%), Overview ready 943.7 ms -> 260.2 ms (−72.4%), Overview + Timeline 943.7 ms -> 285.4 ms (−69.8%), pre-paint `gh` subprocesses 9 -> 3, pre-paint diff fetch eliminated (`true` -> `false`), and light/dark UI captures verified with zero visual regressions.
