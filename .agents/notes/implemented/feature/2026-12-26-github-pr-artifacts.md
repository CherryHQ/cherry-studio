# Agent Note: Read GitHub PR artifacts in both review views

Status: implemented

English | [中文](2026-12-26-github-pr-artifacts.zh.md)

The [current tab](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx) runs in the isolated GitHub WebView. The [page contract](../../../../plugins/github/src/server/pageContract.ts) exposes artifact reads. Credentials stay on the Server.

The [SDK query proposal](../../proposed/architecture/2026-12-30-github-server-queries.md) would move complete report lists from `ctx.cache` to `ctx.query` once verified. The credential and revision checks, lazy loading, retention limits and partial failure behavior below still apply.

## Problem

Reviewers had to leave the PR inbox or workspace panel to read a verification report attached to a pull request. Check logs cover a different part of the review.

## Decision

Both GitHub.com views load reports only while the Artifacts tab is active. The GitHub plugin uses the existing authenticated CLI to read all pages of the PR artifacts endpoint. It reads the versions for the commit shown in the review and the newest retained version of each artifact. The matching versions appear first. Each remaining artifact appears once, and reports associated with a different commit show that distinction and their SHA. Without a known commit the plugin uses GitHub’s current head for selection.

Render Markdown like PR comments. Preview HTML in a scriptless sandbox with a restrictive content security policy. Offer source and a link to the report on GitHub.

The plugin Server caches up to ten complete report lists, including empty results, in `ctx.cache`. Isolated pages share these results and in-flight reads. Partial failures stay out of the cache. Both views check the active GitHub CLI credential locally before showing any cached reports. The cache is scoped to that credential, host, repository, PR number and head SHA. The credential stays on the server. Returning within two minutes reuses the list or joins a pending request. After two minutes the Server reads again. A mounted tab can keep its visible snapshot for the same credential and revision. Refresh checks immediately because reports can be published without a new commit. Unknown revisions bypass the cache.

## Alternatives considered

Requiring the publishing extension would add a dependency for readers. Loading reports with PR details would make ordinary reviews depend on a preview API.

## Consequences

Interactive HTML and remote assets are unavailable in the static preview. If either query fails, reviewers can read the available reports and retry. Partial results can supplement the visible list but never replace the complete cache entry. A failed revision query cannot establish that the commit has no reports. A failed refresh keeps the previous list and its commit context visible.

On account reset, the inbox drops the old PR tabs and the active workspace panel reloads details before fetching reports. Leaving the tab cancels reads for an unknown SHA. Reads for a known SHA can finish for later visits. Late results cannot replace the new target.

## Verification

- AC1 — `githubAdapter.test.ts` checks paginated results, commit association and repository validation.
- AC2 — `GitHubInboxAndIssues.test.tsx` checks lazy loading, retry, source view, HTML restrictions, report links and late responses after switching PRs.
- AC3 — In Electron, open Review PR, select a GitHub.com PR with a verification report, open Artifacts and compare the heading and commit with Source.
- AC4 — `GitHubPrRightPanel.test.tsx` checks reuse, changes of revision and account, cancellation, partial results, and retry after a failed background refresh.
