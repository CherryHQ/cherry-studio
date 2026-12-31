# Agent Note: Sign official plugin releases from main

Status: implemented

English | [中文](2026-12-31-official-plugin-main-deployment.zh.md)

## Problem

After [#31350](https://github.com/CherryHQ/cherry-studio/pull/31350) merged, npm accepted GitHub 1.1.1. The [signing job](https://github.com/CherryHQ/cherry-studio/actions/runs/52907673119/job/163798464740) passed the workflow's main branch condition, but GitHub evaluated the deployment against `refs/pull/31350/merge` and rejected it.

## Decision

Start the release on a protected `main` push. Preserve the [Changesets release decision](../process/2026-12-30-official-plugin-changesets.md) by matching the exact pushed SHA to a merged PR from this repository's `changeset-release/main` into its own `main`.

For an interrupted publication, [recover from main](../../../../docs/dev/references/plugin/publishing.md#release-order) after manual approval. Check the original merge and its ancestry before building that revision without publishing credentials. The current workflow checks the manifest and compares the rebuilt bytes with npm before signing the original source SHA.

## Alternatives considered

Allowing PR refs in the signing environment would widen access. Rerunning the rejected event keeps its deployment ref.

## Consequences

Lookup errors stop publication. Recovery cannot create an npm version or grant execution approvals. Regular releases still need only the reviewed merge.

## Verification

- Regression — `publish.test.sh` checks merge identity, rejects unrelated history and verifies that missing or different npm bytes stop recovery. A matching retry preserves the signed catalog.
