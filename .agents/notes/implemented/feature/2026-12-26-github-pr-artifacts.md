# Agent Note: Read GitHub PR artifacts in both review views

Status: implemented

English | [中文](2026-12-26-github-pr-artifacts.zh.md)

## Problem

Reviewers had to leave the PR inbox or workspace panel to read a verification report attached to a pull request. Check logs cover a different part of the review.

## Decision

Both GitHub.com views load reports only while the Artifacts tab is active. The GitHub plugin uses the existing authenticated CLI to read all pages of the PR artifacts endpoint. The plugin requests the head commit shown in the review, even if a later push has changed the remote head. Without a known commit it uses GitHub’s current head. GitHub chooses the matching version or falls back to an unassociated version. Show that association alongside the report.

Render Markdown like PR comments. Preview HTML in a scriptless sandbox with a restrictive content security policy. Offer source and a link to the report on GitHub.

## Alternatives considered

Requiring the publishing extension would add a dependency for readers. Loading reports with PR details would make ordinary reviews depend on a preview API.

## Consequences

Interactive HTML and remote assets are unavailable in the static preview. A failed request can be retried without reloading the PR. Switching PRs discards pending results from the previous target.

## Verification

- AC1 — `githubAdapter.test.ts` checks paginated results, commit association and repository validation.
- AC2 — `GitHubInboxAndIssues.test.tsx` checks lazy loading, retry, source view, HTML restrictions, report links and late responses after switching PRs.
- AC3 — In Electron, open Review PR, select a GitHub.com PR with a verification report, open Artifacts and compare the heading and commit with Source.
