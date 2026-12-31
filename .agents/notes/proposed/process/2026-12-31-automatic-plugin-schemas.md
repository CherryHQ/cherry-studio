# Agent Note: Publish official plugin schemas from protected main

Status: proposed

English | [中文](2026-12-31-automatic-plugin-schemas.zh.md)

## Problem

After [#31342](https://github.com/CherryHQ/cherry-studio/pull/31342), `distribution.json` selected `schema-v1.3.0` while the public repository still ended at `schema-v1.2.0`. CI generated an artifact, but someone had to dispatch and approve a second workflow to make the tag public. The shared preflight then blocked every official plugin release, including plugins whose own manifest still used an older schema.

## Proposal

Use the reviewed `schemaTag` in [distribution.json](../../../../packages/agent-plugin-format/src/distribution.json) as the publication decision. In the existing release queue, reconcile it on protected `main` when the coordinates or release workflow change and before publishing plugin versions. This covers rollout and missed runs. Keep the [Changesets decision](../../implemented/process/2026-12-30-official-plugin-changesets.md) for npm and the signed catalog.

Generate without distribution credentials. Reuse a published tag after comparing the three public schemas. For a missing tag, compare two builds, validate both examples and pass the exact snapshot to an isolated job. Create the tag once and read back all five files anonymously before npm can proceed. Only initial creation of the distribution branches needs an approved schema bootstrap.

## Alternatives considered

A reminder still depends on someone seeing it. An independent publisher can race a release. Generating a new version on every run would change public URLs without review.

## Acceptance criteria

- AC1 — A protected main push can fill a missing schema tag without a manual action or plugin version bump. A schema-only change cannot publish npm packages or sign the catalog. (verification: unit)
- AC2 — The plugin release path repairs a missed tag before npm. Retrying reuses matching schemas without moving the tag. A name collision, different schema or failed readback blocks publication. (verification: unit)
- AC3 — Pull requests and verification runs stay read-only. Empty repository bootstrap and manual catalog operations retain approval. (verification: unit)

## Risks

A bad version choice persists once public. Correct it with a new reviewed tag. A failed public read can delay npm until a retry. Never replace an existing tag to recover.
