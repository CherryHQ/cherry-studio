# Agent Note: Publish official plugins from the Changesets version PR

Status: proposed

English | [中文](2026-12-30-official-plugin-changesets.zh.md)

## Problem

Git and GitHub shipped 1.1.0 while their private workspaces still report 0.0.1. A maintainer dispatches each release and approves npm and catalog jobs separately. During the [Git release](https://github.com/CherryHQ/cherry-studio/actions/runs/52765765294), npm accepted the archive minutes before its public URL worked. The mandatory second download delayed the listing and can fail after an irreversible publish.

## Proposal

Use the existing Changesets version PR as the release decision. An author names a private plugin workspace in a changeset, selects a semver bump and supplies English and Chinese notes. Require a changeset for that plugin in each PR that changes its runtime source or build entry. Tests and documentation alone need no release. The version PR advances the workspace version, `plugin.json` and both histories together. Only explicitly selected plugins advance. Keep ordinary workspace publication separate. The only npm artifact for an official plugin is its reviewed archive.

When the repository's `changeset-release/main` PR merges into protected `main`, select the plugin version increases from that merge and build from its exact commit. Check the public schemas, catalog checkpoint and host key pin. Build each archive twice without secrets. Publish the identical archive with provenance, then sign its digest and length into the latest catalog. Serialize catalog updates. A successful npm publish needs no immediate public download. On retry, reuse an existing npm version only after comparing its bytes. A failed npm step cannot advance discovery. Replaying a completed release leaves the signed sequence unchanged.

Keep schema writes and manual catalog operations behind a reviewer gate. After both workflows land, move the human approval to that gate and keep the signing environment restricted to protected `main`. Leave online settings unchanged in this stack. This replaces the dispatch, routine approvals and post-publish readback in the [distribution contract](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) and [npm authorization decision](../../implemented/bug-fix/2026-12-30-official-plugin-npm-auth.md). Their source, credential scope, signing, installation and execution rules remain in force.

## Alternatives considered

Publishing private workspaces directly would distribute source packages without the official archive layout. Enabling versioning for every private dependency also advanced unrelated packages in a release rehearsal. Retaining manual dispatch leaves a second release decision after review.

## Acceptance criteria

- AC1 — CI flags plugin code changes without a corresponding changeset in the PR. A plugin changeset produces matching workspace, manifest and bilingual history versions. Ordinary package changes still work and other private workspaces stay unchanged. (verification: release tooling owner, isolated Changesets fixture)
- AC2 — Only the merged version PR selects increased plugin versions from its exact commit. Unrelated changes select none and a multi-plugin merge releases each selected plugin once. (verification: CI owner, event and Git fixtures)
- AC3 — A fresh publish signs the tested archive without a public tarball readback. Failed publication and conflicting existing bytes cannot advance the catalog. Identical retries are idempotent. (verification: distribution owner, local registry and catalog rehearsal)
- AC4 — After the documented environment cutover, routine releases have no manual prompt. Schema writes and maintenance keep a separate approval. The PR itself changes no live permissions. (verification: workflow owner, workflow checks and cutover review)

## Risks

A listing may briefly precede npm mirror availability. The installer still checks the signed integrity and length. Retry the original run after propagation if publication status is uncertain. Switching the signing environment before the workflows land would remove the maintenance gate. Restore that environment's approval before rolling back either workflow.
