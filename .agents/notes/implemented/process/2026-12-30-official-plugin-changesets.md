# Agent Note: Publish official plugins from the Changesets version PR

Status: implemented

English | [中文](2026-12-30-official-plugin-changesets.zh.md)

## Problem

Git and GitHub shipped 1.1.0 while their private workspaces reported 0.0.1. The GitHub overview change in [#31234](https://github.com/CherryHQ/cherry-studio/pull/31234) reached main without a pending release. Each release required a manual dispatch and separate npm and catalog approvals. During the [Git release](https://github.com/CherryHQ/cherry-studio/actions/runs/52765765294), npm accepted the archive minutes before its public URL worked. A mandatory second download could delay listing or fail after an irreversible publish.

## Decision

Use the existing Changesets version PR as the release decision. An author names a private plugin workspace in a changeset, selects a semver bump and supplies English and Chinese notes. Require a changeset for that plugin in each PR that changes its runtime source or build entry. Tests and documentation alone need no release. The version PR advances the workspace version, `plugin.json` and both histories together. Only explicitly selected plugins advance. Keep ordinary workspace publication separate. The only npm artifact for an official plugin is its reviewed archive.

When the repository's `changeset-release/main` PR merges into protected `main`, select the plugin version increases from that merge and build from its exact commit. Check the public schemas, catalog checkpoint and host key pin. Build each archive twice without secrets. Publish the identical archive with provenance, then sign its digest and length into the latest catalog. Serialize catalog updates. A successful npm publish needs no immediate public download. On retry, reuse an existing npm version only after comparing its bytes. A failed npm step cannot advance discovery. Replaying a completed release leaves the signed sequence unchanged.

The `official-plugin-npm` approval job gates schema writes and manual catalog operations. Signing uses `official-plugin-catalog`. Both environments remain restricted to protected `main`. The [cutover](../../../../docs/dev/references/plugin/publishing.md#configure-release-access) removes only the catalog environment's reviewer requirement after both workflows land and older runs finish. This replaces the dispatch, routine approvals and post-publish readback in the [distribution contract](../architecture/2026-12-18-official-plugin-distribution-and-server.md) and [npm authorization decision](../bug-fix/2026-12-30-official-plugin-npm-auth.md). Their source, credential scope, signing, installation and execution rules remain in force. A [proposed change](../../proposed/process/2026-12-31-automatic-plugin-schemas.md) would automate routine schema publication.

## Alternatives considered

Publishing private workspaces directly would distribute source packages without the official archive layout. Enabling versioning for every private dependency also advanced unrelated packages in a release rehearsal. Retaining manual dispatch leaves a second release decision after review.

## Consequences

The [update delivery proposal](../../proposed/architecture/2026-12-31-official-plugin-update-delivery.md) ties Worker review to the signed package. Each new approval record contains only the `live` decision. Automatic qualification remains proposed. The version PR, reproducible build, npm publication and protected maintenance rules remain in force.

A listing can briefly precede npm mirror availability. Installation still checks signed integrity and length. Retry failed pushes at the same commit after propagation. For older PR runs rejected by the environment, use [catalog recovery from main](../bug-fix/2026-12-31-official-plugin-main-deployment.md). A new digest requires fresh evidence for live replacement. Restore catalog reviewers before rolling back either workflow.

## Verification

- AC1 — `bash scripts/official-plugins/changesets.test.sh` rejects missing or inherited release entries and missing translations. The fixture combines public and plugin releases without bumping an unselected private dependent.
- AC2 — The Git fixture selects zero, one and two merged targets. Evaluating the workflow conditions with the GitHub Actions expression library excludes forks, unmerged events, the wrong branch and a mismatched commit.
- AC3 — `publish.test.sh` simulates npm refusal, a delayed mirror, conflicting bytes and identical retries against a local distribution repository. Only the accepted archive advances discovery.
- AC4 — `actionlint` and workflow condition checks cover the automatic path, denied maintenance and schema approvals. The deployment environment cutover is a separate operation.
