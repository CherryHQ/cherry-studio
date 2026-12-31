# Agent Note: Authorize official npm publication with a token

Status: implemented

English | [中文](2026-12-30-official-plugin-npm-auth.zh.md)

## Problem

The [first Git plugin release](https://github.com/CherryHQ/cherry-studio/actions/runs/52674314177) passed the catalog key check, but the npm registry did not authenticate publication of the new package using Trusted Publishing. The catalog job correctly did not run.

## Decision

The [Changesets proposal](../../proposed/process/2026-12-30-official-plugin-changesets.md) revisits release triggers, approval and npm readback timing.

Use `NPM_TOKEN` for npm registry authentication, as in regular package releases. Expose it as `NODE_AUTH_TOKEN` only in the publish step of the approved `official-plugin-npm` job on protected `main`. This supersedes only the npm registry authentication choice in the [official distribution decision](../architecture/2026-12-18-official-plugin-distribution-and-server.md). Keep provenance, archive readback, and separate catalog approval and signing. See the [publishing reference](../../../../docs/dev/references/plugin/publishing.md) for token scope and access.

## Alternatives considered

Keep Trusted Publishing and register every new package before configuring it in npm, or use a token only for first publication. The first option did not unblock the new packages with the existing release setup; the second would add two credential paths to the same workflow.

## Consequences

Maintainers must scope and rotate the token. An expired token or one without package write access stops npm publication; it cannot authorize a catalog update or sign an archive.

## Verification

- Regression — A local registry fixture rejects the npm request without `NODE_AUTH_TOKEN` and accepts it with the step-scoped test token. The Git and GitHub archives both pass the simulated publication and catalog readback in `publish.test.sh`. Live publication still requires an approved run with the configured secret.
