# Agent Note: Publish official plugin schemas from protected main

Status: implemented

English | [中文](2026-12-31-automatic-plugin-schemas.zh.md)

## Problem

After [#31342](https://github.com/CherryHQ/cherry-studio/pull/31342), `distribution.json` selected `schema-v1.3.0` while the public repository still ended at `schema-v1.2.0`. CI generated an artifact, but someone had to dispatch and approve a second workflow to make the tag public. The shared preflight then blocked every official plugin release, including plugins whose own manifest still used an older schema.

## Decision

Use the reviewed `schemaTag` in [distribution.json](../../../../packages/agent-plugin-format/src/distribution.json) as the publication decision. In the existing release queue, reconcile it on protected `main` when the coordinates or release workflow change and before publishing plugin versions. This covers rollout and missed runs. Keep the [Changesets decision](2026-12-30-official-plugin-changesets.md) for npm and the signed catalog.

Generate without distribution credentials. Reuse a published tag after comparing the three public schemas. For a missing tag, compare two builds, validate both examples and pass the exact snapshot to an isolated job. Create the tag once and read back all five files anonymously before npm can proceed. Only initial creation of the distribution branches needs an approved schema bootstrap.

## Alternatives considered

A reminder still depends on someone seeing it. An independent publisher can race a release. Generating a new version on every run would change public URLs without review.

## Consequences

A bad version choice persists once public. Correct it with a new reviewed tag. A failed public read can delay npm until a retry. Never replace an existing tag to recover.

## Verification

- AC1 — `release.test.ts` checks the trigger paths and job dependencies. Running the workflow commands against a local Git remote with only a distribution change selected no plugins, added one tag and left both branches unchanged.
- AC2 — `publish.test.sh` covers a missed tag and reuse after an example changes. It rejects an unreachable remote, a same-named branch, different contracts and failed readback. Workflow conditions block npm until a new tag passes readback.
- AC3 — `actionlint` and GitHub Actions expression tests cover PRs, read-only verification, unprotected branches and denied approvals. The local remote accepts an empty repository bootstrap retry after failed readback and rejects adding a new tag through bootstrap once initialized.
