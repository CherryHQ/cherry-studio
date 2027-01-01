# Agent Note: Progressive loading and unified detail layout for GitHub PR and Issue views

Status: proposed

English | [中文](2027-01-01-github-pr-issue-progressive-detail.zh.md)

## Problem

Opening a GitHub Pull Request or Issue in Cherry Studio currently feels slow, visually unfocused, and fragmented across surfaces:

1. **All-or-nothing detail loading blocks first paint.** Opening the session PR panel (`route === 'detail'`) holds the entire WebView on a single generic `<Skeleton>` until `readPage` finishes auth checks, a monolithic GraphQL detail query (including all comments, review threads, paginated file lists up to every changed file, and up to 10 pages of CI check contexts), and a full unified PR diff download plus server-side diff parsing—even though the user lands on the Overview tab. In the PR Inbox and Issues launchpad pages, opening a view also pays redundant auth waterfalls before list and detail queries begin, and switching PRs still waits on the same monolithic detail payload.
2. **Every read RPC pays repeated CLI auth/credential process overhead.** Host read queries force `identify(..., refresh = true)` before and after execution, and the GitHub plugin ignores `refresh`, repeatedly spawning `gh --version`, `gh auth status`, and `gh auth token` subprocesses. Splitting detail data into concurrent per-section fetches without fixing read-path identity caching would amplify subprocess overhead instead of improving latency.
3. **Artifacts refetch and flash on unrelated interactions.** Switching tabs inside `<Activity>`, receiving the host's 60-second page invalidation heartbeat, or posting an unrelated PR comment clears `verifiedKey` and replaces already-rendered PR artifacts with a loading state.
4. **Fragmented, unfocused layout with nested cards and split code/review surfaces.** The PR detail panel and PR Inbox maintain two divergent layouts with 5 equal-weight tabs (`Overview`, `Checks`, `Reviews`, `Code`, `Artifacts`). CI checks are duplicated across a pill popover, an overview section, and a dedicated tab. Comments and review threads nest bordered cards inside tinted cards inside diff blocks, while `commits` are omitted from the activity timeline. Meanwhile, the sidebar `Files` tab renders a hand-rolled `<details>` viewer ([PinnedChanges.tsx](../../../../plugins/github/src/ui/PinnedChanges.tsx)) that diverges from the host diff surface, and the Inbox code tab omits pushing anchored `reviewThreads` into `PatchDiff` annotations.

## Current behavior and evidence

- **Monolithic `detail` route blocks initial render:** [GitHubApp.tsx](../../../../plugins/github/src/ui/GitHubApp.tsx) renders `<Skeleton role="status" className="m-4 h-16 rounded-lg" />` via [definePage](../../../../packages/plugin-sdk/src/page/react.ts) until [surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx) `readPage` completes `getAuthStatus(signal, true)`, `getRepoPullRequestDetail`, `getRepoPullRequestDiff`, and `reviewFiles(diff, truncated)`. The diff is preloaded solely so [reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts) `quoteReview` can validate line ranges against the initial model.
- **Monolithic detail GraphQL and sequential pagination:** [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts) `getRepoPullRequestDetail` executes `REPO_PR_DETAIL_QUERY` (metadata, body, labels, review requests, 100 checks, 100 commits, 50 reviews, 100 comments, 100 review threads × 50 comments, and 100 files), then loops sequentially over `PR_FILES_PAGE_QUERY` and up to `MAX_CHECK_CONTEXT_PAGES` (10) pages of `PR_CHECK_CONTEXTS_PAGE_QUERY`. In [pages.ts](../../../../plugins/github/src/server/pages.ts), `inbox.detail` additionally awaits `agent.sessions(account, pr)` before returning.
- **Redundant identity and auth subprocesses on reads:** [SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts) runs `revalidate(signal)` (`identify(signal, undefined, true)`) before and after every `queryPage` call. [surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx) `identity` ignores `refresh` and always runs `getAuthStatus(signal, true)` (`gh --version` + `gh auth status`) and `getPrArtifactCredential` (`staleTime: 0`, `gh auth token`). In addition, [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) and [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx) call `client.auth.status({})` (which also forces `force = true` in `pages.ts`) before `inbox.list` / `issues.list` despite `readPage` already returning `{ account, host }`.
- **Artifacts reset on tab switch and page heartbeat:** [PageActions.ts](../../../../src/main/services/plugins/PageActions.ts) broadcasts an invalidation tick every 60 seconds, and any page mutation triggers `onInvalidate`. [GitHubPrArtifactsTab.tsx](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx) subscribes via `usePageInvalidation(() => setReload(v => v + 1))` and runs `setVerifiedKey(undefined)` + `setStatus('loading')` on every `<Activity>` resume and reload, hiding the loaded report list even when the server cache is warm.
- **Broken inline review threads and divergent diff chrome:** [GitHubPrCodeTab.tsx](../../../../plugins/github/src/ui/GitHubPrCodeTab.tsx) loops over `detail.reviewThreads` to collect `orphans` but never calls `pushAnnotation` for threads anchored inside the diff, and wraps each file in a shadowed card instead of the host's flat [DiffFileSection.tsx](../../../../src/renderer/components/diff/DiffFileSection.tsx) border-separated sections and [FileCommentBox.tsx](../../../../src/renderer/components/FileCommentBox.tsx) styling. Meanwhile, [GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) renders [PinnedChanges.tsx](../../../../plugins/github/src/ui/PinnedChanges.tsx) instead of `@cherrystudio/ui/diff` [PatchDiff](../../../../packages/ui/src/diff.tsx), and [prReviewLogic.ts](../../../../plugins/github/src/ui/prReviewLogic.ts) `buildConversation` excludes `commits` and body-less review decisions.
- **Overlapping decisions reconciled by this Spec:**
  - [Git and GitHub plugins](../../implemented/feature/2026-12-03-git-github-plugins.md) — partial replacement: replaces the 5-tab PR right panel layout (including the dedicated Checks tab and Review tab) with a unified `Overview | Code | Artifacts` structure, hover-only CI presentation, single-rail timeline, and merged code-and-review tab while preserving GitHub auth isolation, write checks, PR creation, and Agent handoff boundaries.
  - [Host diff surface](../../implemented/architecture/2026-12-15-host-diff-surface.md) — still valid and extended: preserves host ownership of `StyledDiffView` / `DiffReviewPanel` and plugin usage of `@cherrystudio/ui/diff` `PatchDiff` (with zero direct `@pierre/diffs` imports in `plugins/github`), extending `PatchDiff` options and visual chrome parity so PR diffs match host diffs.
  - [Read GitHub PR artifacts](../../implemented/feature/2026-12-26-github-pr-artifacts.md) — still valid with refinement: preserves credential-scoped caching, lazy loading, 2-minute freshness, explicit refresh, HTML sandbox CSP, and partial-failure handling while refining WebView presentation to keep verified visible snapshots across tab switches and unrelated invalidations (SWR) instead of flashing back to loading.
  - [External plugin UI in host slots and WebViews](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md) — still valid: preserves isolated WebView execution, server-validated `quote` approval flow into the live composer, and account/credential revocation semantics.
  - [Server query contract](../../implemented/architecture/2026-12-30-github-server-queries.md) — still valid and extended: preserves `ctx.query` ownership, per-resource invalidation, and scoped page subscriptions while splitting monolithic PR/Issue detail resources into independent query slices (`pr.overview`, `pr.timeline`, `pr.checks`, `pr.files`, `issues.overview`, `issues.comments`).
  - [Official plugin page entry](../../implemented/simplification/2026-12-30-official-plugin-page-entry.md) — still valid: single `apps/index.html` entry and route switching remain unchanged.

## Bounded context and domain model

| Concept | Identity and lifetime | Responsibility |
| --- | --- | --- |
| PR Seed Projection | `(host, owner, repo, number)` peeked synchronously from server `ctx.query` cache (`detail`) or active list item (`inbox`) | Renders the page shell, Hero title, state, branch names, diff totals, and labels at 0 ms without blocking on network calls. |
| PR Core Overview Slice (`pr.overview`) | `(host, identity, owner, repo, number, 'overview')` in `ctx.query` | Supplies authoritative PR metadata, permissions, mergeability, `baseRefOid`/`headRefOid`, description `body`, reviewers, labels, aggregate CI rollup counts (no pagination), and tab counts. |
| PR Timeline Slice (`pr.timeline`) | `(host, identity, owner, repo, number, 'timeline')` in `ctx.query` | Supplies `commits`, `reviews` (including body-less approvals/requests), `comments`, and `reviewThreads` for the single-rail activity timeline and inline diff annotations. |
| PR Checks Slice (`pr.checks`) | `(host, identity, owner, repo, number, 'checks')` in `ctx.query` | Lazily loads detailed check runs, commit statuses, and pagination only when the user hovers/opens the CI popover (or background-prefetches page 1 when failures exist). |
| PR Code & Review Slice (`inbox.diff` + `pr.files`) | `(host, identity, owner, repo, number, revision)` in `ctx.query` | Lazily loads unified diff patches and paginated `files` (`viewerViewedState`) only when the user opens the `Code` tab. |
| Page-Scoped Comparison Snapshot | Per-page closure map `(owner, repo, number) -> ReviewComparison` inside `pages.ts` | Binds the server-parsed diff lines (`reviewFiles`) loaded by `inbox.diff` to the active page model so `quoteReview` validates line ranges and optional comment text without forcing diff preload during `readPage`. |
| Hover CI Entry | Single status-card row inside `Overview` with hover/focus/click popover | Serves as the sole CI surface in PR detail (no separate `Checks` tab, no duplicate header pill or overview section). |
| Dual-Target Inline Code Comment | Draft anchored to `(path, side, startLine, line, commitOid)` inside `PatchDiff` | Offers two explicit actions from one host-styled inline box: send excerpt + optional comment to the host chat composer (`quote`) or submit to GitHub (single comment or pending review draft). |
| Issue Overview & Comments Slices (`issues.overview`, `issues.comments`) | `(host, identity, owner, repo, number, 'overview' | 'comments', cursor?)` in `ctx.query` | Separates issue metadata + body from paginated comments, skipping extra comment fetches when `commentsCount === 0` or inline-eligible (`<= 15`). |
| Artifacts SWR View State | `(credential, host, owner, repo, number, headRefOid)` in `GitHubPrArtifactsTab` | Preserves verified rendered reports across tab switches and background revalidation; clears only on credential mismatch, revision change, or PR switch. |

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| Main host ([SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts), [PageActions.ts](../../../../src/main/services/plugins/PageActions.ts)) | Passes `refresh = false` on read-only `queryPage` identity checks while keeping `refresh = true` on `decide`/`invoke` writes; enforces `quote` approval and session composer delivery. |
| `@cherrystudio/ui/diff` ([diff.tsx](../../../../packages/ui/src/diff.tsx)) | Owns shared `PatchDiff` rendering, theme tokens, gutter utility styling, and optional `formatUnmodifiedLines` / `fontSize` / `lineHeight` / `diffIndicators` parity with host [StyledDiffView.tsx](../../../../src/renderer/components/diff/StyledDiffView.tsx). |
| GitHub Server ([surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx), [pages.ts](../../../../plugins/github/src/server/pages.ts), [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts), [githubQueries.ts](../../../../plugins/github/src/server/githubQueries.ts), [reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts)) | Owns identity/auth caching, sliced GraphQL loaders, per-slice `ctx.query` invalidation, synchronous seed peeking, page-scoped `comparisons` binding for `quoteReview` (with optional comment text), and `detail`-route access control in [pageCalls.ts](../../../../plugins/github/src/pageCalls.ts). |
| GitHub WebView UI (`plugins/github/src/ui/`) | Owns the shared `GitHubPrDetailView` (used by both `GitHubPrRightPanel` and `GitHubPrInboxPage`), `GitHubPrStatusCard` (with single hover CI popover), `GitHubPrTimeline`, unified `GitHubPrCodeTab` (host-aligned flat diff + inline review threads + dual-button comment box), SWR `GitHubPrArtifactsTab`, and aligned `GitHubIssuesPage`. |

## Invariants

1. **No blocking diff or paginated side-data in `readPage`.** Opening `route === 'detail'` must never fetch unified diffs, paginated file lists, paginated check contexts, or PR artifacts before rendering the page shell.
2. **Read-path identity checks stay warm; writes always verify live identity.** Read-only `queryPage` calls pass `refresh = false` to `identity()` and reuse bounded auth/version caches; every write action (`decide` / `invoke`) and explicit refresh still validates live account/credential state (`refresh = true`).
3. **Server-verified quote boundary remains intact.** `quoteReview` never trusts arbitrary line text or coordinates supplied by the WebView; it validates `(file, side, start, end)` strictly against the server-parsed `ReviewComparison` recorded in the current page's closure when `inbox.diff` ran, and bounds optional `comment` length so the combined preview never exceeds `pageActionPreviewLimit`.
4. **CI has exactly one hover surface and no standalone tab.** Neither `GitHubPrRightPanel` nor `GitHubPrInboxPage` may render a dedicated `Checks` tab or duplicate CI summaries across multiple regions; CI status lives solely on the status decision card row and reveals details on hover/focus/click popover.
5. **Artifacts never leak across credentials and never flash on idle triggers.** While actively mounted and verified for the same `(credential, host, owner, repo, number, headRefOid)`, receiving the 60-second heartbeat or mutating PR comments must never clear the rendered artifact snapshot. On `<Activity>` re-entry from hidden, the tab preserves its in-memory snapshot while withholding display until a fresh, coalesced live credential check confirms the active CLI credential; any credential mismatch, credential-probe failure, or `headRefOid` change immediately withholds the stale snapshot.
6. **Zero direct `@pierre/diffs` imports in `plugins/github` and visual parity with host diff.** All PR diff views (`detail` and `inbox`) render through `@cherrystudio/ui/diff` `PatchDiff` inside flat `border-b` file sections matching host [DiffFileSection.tsx](../../../../src/renderer/components/diff/DiffFileSection.tsx), and [PinnedChanges.tsx](../../../../plugins/github/src/ui/PinnedChanges.tsx) is removed.
7. **Every anchored review thread renders inline in `Code` and stays synchronized with `Timeline`.** Threads whose `(path, line, side)` match a visible file diff render as `PatchDiff` line annotations; unanchored/outdated threads appear in the collapsible out-of-diff banner; clicking a thread link in `Timeline` switches to `Code` and reveals that file/line.
8. **Dual-target inline comment respects session scope.** `Send to input` is enabled only when a live host session scope exists (`route === 'detail'`, or an explicit linked session fallback); `Send to GitHub` works in both `detail` and `inbox` with explicit single-comment and pending-review modes.
9. **Flat single-layer card hierarchy.** The overview status decision card is a single rounded container; timeline commits and body-less reviews render as borderless compact rows; comment/review bodies and inline threads use at most one clean surface boundary (no card nested inside tinted card inside diff box).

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
| `Send to GitHub` single comment or review fails | Preserve the user's draft text in the inline composer (or `reviewDraftStore`) and surface the error toast. | User edits or retries without losing drafted feedback. |
| Active `gh` CLI credential changes while viewing `Artifacts` | Credential probe returns `PR_ARTIFACT_CREDENTIAL_CHANGED`; UI immediately hides the prior account's reports and prompts refresh/re-auth. | Explicit refresh or page revalidation loads under the new credential. |
| Issue has 0 comments or >100 comments | `issues.overview` skips `issues.comments` when `commentsCount === 0` (or embeds `<= 15`); long discussions render body immediately and paginate `issues.comments` via cursor. | Clicking Load More fetches the next cursor page without re-fetching issue body. |

## Falsifiable assumptions and revisit conditions

- **Four PR slices (`overview`, `timeline`, `checks`, `files`+`diff`) balance perceived speed against `gh` subprocess overhead.** Measure end-to-end time-to-first-content and total `gh` process count before and after slicing on cold and warm PRs (small PR vs 100+ file / 100+ check PR). Revisit slice boundaries if spawning two parallel GraphQL calls (`overview` + `timeline`) regresses median total load time on small PRs due to CLI startup overhead; if so, evaluate inlining small comment/commit counts into `overview` or moving GraphQL execution to authenticated direct HTTP in Main.
- **Hover-triggered CI popover with click-to-pin covers log inspection and Agent Autofix.** Revisit if users with 50+ failing checks routinely need full-pane log search or multi-job comparison inside Cherry rather than inside a pinned popover or external GitHub Actions link.
- **Read-only `identify(signal, false)` with 30s auth cache does not mask real account switches.** Revisit if CLI account switching mid-read produces stale UI beyond one refresh cycle; write paths always enforce `refresh = true`, and explicit Refresh / viewer mismatch invalidates immediately.

## Alternatives considered

1. **Adopt an automatic skeleton library (`boneyard-js` or `react-zero-skeleton`).** Rejected because `boneyard-js` requires headless Playwright DOM capture across arbitrary resizable sidebar widths inside an isolated Electron protocol, while runtime Fiber/DOM skeleton libraries add bundle weight and React 19 maintenance risk for content-heavy Markdown/timeline sections that only need ~30 lines of local `@cherrystudio/ui` `<Skeleton>` placeholders.
2. **Keep diff preloading in `detail` `readPage` for `quoteReview`.** Rejected because fetching and parsing up to 512 KiB of unified diff before rendering Overview is the single largest blocker on opening the PR panel; moving comparison storage into `pages.ts` page-scoped state preserves identical server-side verification while making `Code` truly lazy.
3. **Keep a dedicated `Checks` tab alongside the status-card CI row.** Rejected because maintaining CI status in three places (header pill, overview section, and separate tab) dilutes visual hierarchy and encourages eager check pagination; a single hover/pin popover anchored to the status card's CI row keeps the top bar clean (`Overview | Code | Artifacts`) and fetches check details strictly on demand.
4. **Split PR detail into fine-grained per-widget queries without fixing `SurfacePublication` read revalidation.** Rejected because every `queryPage` currently triggers two `identify(refresh = true)` passes (`gh --version` + `gh auth status` + `gh auth token`), which would multiply subprocess spawns and make cold loads slower.
5. **Keep separate `PinnedChanges.tsx` for the sidebar and `GitHubPrCodeTab.tsx` for Inbox.** Rejected because it duplicates diff UX, leaves the sidebar without syntax highlighting or inline review threads, and breaks visual consistency with the host diff panel.

## Proposal

Deliver the work across three stacked implementation PRs above this Spec:

### Layer 1: Read-path auth caching and Artifacts SWR stability

1. **Host read-path revalidation ([SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts)):** Keep `identify(signal, starting?, refresh = true)` fail-closed by default, run a live identity check (`refresh = true`) once when opening a new account-bound page, and pass `refresh = false` only on subsequent read-only `queryPage` calls while retaining `refresh = true` for `decide` / `invoke` write operations and explicit refreshes.
2. **GitHub auth & credential caching ([surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx), [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts), [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx), [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx)):**
   - Pass `refresh` through `identity(signal, refresh)` -> `observe(signal, host, refresh)` so read queries reuse `AUTH_CACHE_TTL_MS` (30s) after live open verification.
   - Memoize `gh --version` per resolved executable path.
   - Separate live artifact authorization from ordinary read-path identity caching: keep `readArtifactCredential` live (`staleTime: 0`, coalescing concurrent in-flight probes) and invalidate any cached credential state immediately when `revoke()` retires an account.
   - Remove the redundant initial `client.auth.status({})` waterfall before `inbox.list` and `issues.list` by starting from the live-verified `{ account, host }` model returned by `readPage`.
3. **Artifacts SWR ([GitHubPrArtifactsTab.tsx](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx)):**
   - Keep the last verified snapshot visible while mounted across passive 60s heartbeats and unrelated PR comment invalidations (revalidating without flashing back to loading for a known 40-char `headRefOid`).
   - On `<Activity>` re-entry from hidden, preserve the snapshot in memory while withholding its display until a live `artifactCredential` probe verifies the active credential, then rebind the active server reports reading (served from the server's 2-minute cache when fresh) so a subsequent explicit Refresh hits GitHub immediately. Clear immediately on credential mismatch, credential-probe failure, or `headRefOid` change; bypass freshness caching when `headRefOid` is unknown.

### Layer 2: Backend data slicing, instant `detail` shell, and page-scoped `quoteReview`

4. **Sliced PR & Issue RPCs ([rpcContract.ts](../../../../plugins/github/src/server/rpcContract.ts), [pageContract.ts](../../../../plugins/github/src/server/pageContract.ts), [pageCalls.ts](../../../../plugins/github/src/pageCalls.ts), [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts), [githubQueries.ts](../../../../plugins/github/src/server/githubQueries.ts)):**
   - Split `REPO_PR_DETAIL_QUERY` into `pr.overview`, `pr.timeline`, `pr.checks`, and `pr.files` with independent `ctx.query` resource kinds and targeted invalidation in `affectsItem`.
   - Split `getRepoIssueDetail` into `issues.overview` (embedding up to 15 comments when small) and cursor-paginated `issues.comments`.
   - Expose `agent.sessions` as an independent read call instead of awaiting it inside `inbox.detail`.
   - Open `inbox.diff`, `pr.files`, `inbox.setFileViewed`, `inbox.editComment`, and `inbox.react` to the `detail` route in `pageCalls.ts`, guarded by `pages.ts` `requestedItem`.
5. **Instant `detail` `readPage`, minimal shell consumer & extended `quoteReview` ([surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx), [pages.ts](../../../../plugins/github/src/server/pages.ts), [reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts), [review.ts](../../../../plugins/github/src/review.ts), [GitHubApp.tsx](../../../../plugins/github/src/ui/GitHubApp.tsx), [GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx)):**
   - `readPage` for `route === 'detail'` returns `{ labels, host, owner, repo, number, seed?, prDefaultMergeMethod }` immediately without awaiting full detail or diff, using a synchronous `peekPullRequestSeed` lookup on `ctx.query`.
   - Update `GitHubApp.tsx` route discrimination (`'owner' in data && 'repo' in data && 'number' in data`) and the minimal shell consumer in `GitHubPrRightPanel.tsx` in Layer 2 so the new detail page model ships self-contained before Layer 3's unified UI redesign.
   - Store parsed `ReviewComparison` snapshots inside the `detail` page's closure in `pages.ts` whenever `inbox.diff` resolves, and validate `quoteReview` against that stored snapshot.
   - Extend `quoteReview` / `quotePreview` to accept an optional bounded `comment?: string` alongside `{ file, side, start, end }` so inline code comments can be sent straight to the host chat composer.

### Layer 3: Unified PR/Issue detail layout, hover-only CI, single-rail timeline, and host-aligned diff + review tab

6. **Host diff parity in `@cherrystudio/ui/diff` ([packages/ui/src/diff.tsx](../../../../packages/ui/src/diff.tsx)):**
   - Add optional `formatUnmodifiedLines`, `fontSize`, `lineHeight`, and `diffIndicators` props to `PatchDiff` so PR diffs match host [StyledDiffView.tsx](../../../../src/renderer/components/diff/StyledDiffView.tsx).
7. **Unified PR detail shell & overview (`plugins/github/src/ui/`):**
   - Introduce shared `GitHubPrDetailView`, `GitHubPrStatusCard`, and `GitHubPrTimeline` consumed by both [GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) and [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) with `@container` responsive layout.
   - Top bar exposes only `Overview | Code (+N -M) | Artifacts` plus comment anchor and adaptive primary CTA.
   - `GitHubPrStatusCard` groups state/conflicts, reviewers, labels, and the **sole hover/focus/click CI check row** (with mini segmented progress bar and lazy popover backed by `pr.checks`, log expansion, and Agent Autofix); remove `GitHubPrChecksTab`, `GitHubPrChecksSection`, and duplicate top-bar `GitHubPrChecksPill`.
   - `GitHubPrTimeline` renders a GitHub-style single vertical rail combining `commits`, `reviews` (including body-less state changes), `comments`, and compact `reviewThreads` jump links, with filter/search/sort and flat single-layer styling.
   - Flatten `GitHubPrArtifactsTab` into border-separated collapsible rows without nested cards.
8. **Merged `Code` (Code + Review) tab & dual-button inline comment ([GitHubPrCodeTab.tsx](../../../../plugins/github/src/ui/GitHubPrCodeTab.tsx)):**
   - Remove [PinnedChanges.tsx](../../../../plugins/github/src/ui/PinnedChanges.tsx) and mount `GitHubPrCodeTab` in both `detail` and `inbox`.
   - Fix the missing `pushAnnotation` bug so anchored `reviewThreads` render inline below their diff lines with single-layer flat styling, reply/resolve/edit/react, and Agent handoff.
   - Align file sections with host [DiffFileSection.tsx](../../../../src/renderer/components/diff/DiffFileSection.tsx) (flat `border-b`, matching header & Reviewed pill, responsive file tree at `672px` breakpoint).
   - Mirror host [FileCommentBox.tsx](../../../../src/renderer/components/FileCommentBox.tsx) for the inline line composer with two buttons: **`Send to input`** (optional empty body for pure quote, via `propose` -> `quoteReview` when in a session-scoped view; graceful copy/linked-session fallback in Inbox) and **`Send to GitHub`** (single inline comment default + dropdown `Add to pending review`).
9. **Issue Page alignment ([GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx)):**
   - Upgrade the right detail pane to the same visual hierarchy: compact top bar, 0 ms Hero header from list seed, 2-row compact metadata card (assignees + labels), flat description, and single-rail paginated comments timeline + bottom composer; replace full-pane Ghost swaps with section-level `<Skeleton>` placeholders.
   - Sync i18n keys across `plugins/github/src/locales/*.json`.

## Compatibility and migration

- **Zero SQLite migrations and zero plugin manifest breaking changes:** All new slices use existing `ctx.query` and `pageContract` transport without adding tables or altering package signing/manifest schemas.
- **Preserved existing consumers:** Legacy `pr.detail` / `inbox.detail` RPCs (used by MCP, agent context, or external tests) remain functional or compose over the underlying loaders until migrated.
- **Incremental stacked rollout:** Layer 1 (auth caching + Artifacts SWR) -> Layer 2 (sliced server queries + instant `detail` shell + page-scoped `quoteReview`) -> Layer 3 (unified PR/Issue UI + hover-only CI + single-rail timeline + host-aligned diff & dual-button inline comments). Only the final layer covering all ACs transitions this note to `implemented/`.

## Acceptance criteria

- AC1 — Read-only `queryPage` calls pass `refresh = false` to `identity()` while write approvals (`decide`/`invoke`) keep `refresh = true`, and opening Inbox or Issues issues zero redundant `auth.status` round-trips before the first list fetch. (verification: unit)
- AC2 — Opening a PR in `GitHubPrArtifactsTab` preserves its verified rendered report list across 60-second host invalidation ticks and unrelated PR comment mutations without flashing back to loading, withholds hidden snapshots on `<Activity>` re-entry until a live coalesced credential check verifies the active credential (hiding immediately on external CLI credential switch within the auth cache window, credential probe failure, or `headRefOid` change), rebinds active server readings on resume so the first explicit Refresh fetches upstream reports, and bypasses freshness caching for unknown revisions. (verification: renderer)
- AC3 — Opening the session PR panel (`route === 'detail'`) renders the page shell and Hero header immediately from `readPage` without fetching unified diffs, paginated files, or paginated checks; switching to `Code` fetches diff and file viewed states lazily and records the server-side `ReviewComparison` snapshot for that page. (verification: unit)
- AC4 — Opening a PR in either the session panel or PR Inbox fetches `pr.overview` and `pr.timeline` independently so the status decision card and description render without waiting for timeline comments, review threads, check pagination, or file diffs; `agent.sessions` loads without blocking PR overview delivery. (verification: unit)
- AC5 — Opening an Issue renders the Hero header immediately from the list seed, loads `issues.overview` independently of long comment lists, skips extra comment fetches when `commentsCount === 0`, and paginates `issues.comments` beyond 100 comments via cursor. (verification: unit)
- AC6 — PR detail exposes CI checks in exactly one place—the status decision card's CI row with aggregate rollup progress—and displays detailed checks, expandable logs, and Agent Autofix only inside its hover/focus/click popover, with no standalone `Checks` tab or duplicate CI pill/section. (verification: renderer)
- AC7 — The PR `Overview` activity section renders a GitHub-style single vertical timeline merging commits, reviews (including body-less approvals/requests), comments, and clickable review-thread jump links to `Code`, without multi-layer nested bordered cards. (verification: renderer)
- AC8 — Both the session PR panel (`detail`) and PR Inbox (`inbox`) render PR diffs through `@cherrystudio/ui/diff` `PatchDiff` with flat host-aligned `DiffFileSection` chrome (removing `PinnedChanges.tsx`), and anchored `reviewThreads` render inline below their matching diff lines while unanchored threads appear in the out-of-diff banner. (verification: renderer)
- AC9 — Clicking a diff gutter line in `Code` opens a host-styled inline comment box with two actions: `Send to input` validates the line range and optional comment through server-side `quoteReview` and populates the active session composer in `detail` (with graceful fallback in `inbox`), and `Send to GitHub` submits a single inline comment or adds it to a pending review draft. (verification: Electron)
- AC10 — Comparable before/after performance measurements and light/dark UI captures confirm faster PR detail first-meaningful paint, elimination of pre-paint diff blocking on `detail`, visual alignment with the host diff viewer, and zero visual regressions across PR panel, PR Inbox, and Issues. (verification: Electron)

## Risks

- **Parallel CLI subprocesses on cold opens:** Running `pr.overview` and `pr.timeline` concurrently spawns two `gh api graphql` processes at once; if `gh` startup overhead on Windows outweighs GraphQL server latency on tiny PRs, benchmark results must verify net improvement before finalizing slice boundaries.
- **Hover popover ergonomics for large check suites:** Putting CI details exclusively in a hover popover could feel cramped when a PR has dozens of checks or long failed logs; the popover must support click-to-pin, scrollable check lists, failed-first sorting, and clean in-popover log expansion so hover never accidentally dismisses while reading logs.
- **Dual-button inline comment confirmation friction:** In `route === 'detail'`, `Send to input` routes through the existing host `quote` approval flow (`PageActions.propose`); reviewers must verify the confirmation preview clearly displays both the quoted code range and the user's inline comment without obscuring the target line.
- **Diff comparison staleness after force-push:** Because `inbox.diff` loads lazily after `pr.overview`, a force-push between overview and `Code` tab open can advance `headRefOid`; the server must pin `baseRefOid...headRefOid` and surface an explicit outdated-diff banner rather than anchoring inline comments or quotes onto a stale commit.
