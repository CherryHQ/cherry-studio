# Agent Note: One first-release contract for official plugins

Status: proposed

English | [中文](2026-12-28-official-plugin-contract-v1.zh.md)

## Problem

An author can pack and verify the generated example, then see installation refuse its only entry. A second author can supply a working server but get a panel they never requested. Both outcomes come from treating development formats as releases.

## Current behavior and evidence

At `26f0e0cdee7a`, the example uses `native.ui`. A hosted MCP declaration also passes packaging. The installer refuses both. A Worker declaring SDK `^1.0.0` fails even on SDK 1.3. A legacy summary with a route creates a `page` panel. On 2026-12-28 the public distribution had an empty catalog branch, no schema tags and no public npm package for either plugin. The last released desktop has no installer. Until the next release, the development build shares its version number.

## Bounded context and domain model

A release binds a plugin ID and package version to archive bytes. The extension schema describes those bytes. The host SDK and desktop ranges determine which hosts can use them. A running server declares placements for its activation. A Worker can update content in an existing placement.

## Ownership and boundaries

[Distribution](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) owns package shape and proof of origin. [Worker admission](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) owns execution approval. [Host extensions](../../implemented/architecture/2026-12-28-plugin-host-extensions.md) own placement. [Git](../../implemented/architecture/2026-12-28-git-official-package.md) owns repository operations. Only their pre-release version and format decisions change here.

## Invariants

The CLI and host use the same offline manifest validator. Inspection never runs the payload. Catalog signatures, integrity, revocation, consent, update recovery and [community preview isolation](../../implemented/architecture/2026-12-26-community-plugin-distribution.md) remain independent checks.

## Lifecycle, failure, and recovery

Packing rejects unsupported declarations. A compatible host verifies the signed release before installation. After enablement it publishes explicit slots. A missing Worker approval keeps the validated GenUI fallback. Invalid entries fail admission. Authors rebuild unpublished fixtures without migrating user data.

## Falsifiable assumptions and revisit conditions

Check public tags, catalog and npm identities again before publication. If a prior release exists, preserve its bytes and version and review compatibility before changing the contract.

## Alternatives considered

Lowering the manifests alone leaves the Worker gate and obsolete sample intact. Keeping implicit placements would require authors to understand two sets of defaults.

## Proposal

Use one official `schema-v1.0.0` extension and host SDK `1.0.0`. Require a server and reject `native.ui` and hosted MCP declarations. Optional Workers require `ui.worker`, protocol 1, a slot ID and the matching entry. Keep exact archive approval separate. Remove the separate Worker schema command and the legacy slot conversion.

## Compatibility and migration

Start both unpublished packages at `1.0.0` with SDK `^1.0.0`. Preserve their desktop range. The isolated trial uses the repository version. Only hosts with the installer evaluate these ranges. Keep the private SDK package version, upstream Agent Plugins 1.1.0 schema, community inspection, worktrees and caches unchanged.

## Acceptance criteria

- AC1 — Both official packages verify on SDK 1.0 with the current source build. The installer rejects requests outside the declared engine ranges. (verification: signed releases)
- AC2 — The example and both packages use server entries. Editor and CLI reject UI and hosted declarations on the official channel. Community inspection stays separate. (verification: schema and archive tests)
- AC3 — Static and Worker builds share a schema. Missing permissions, bad entries and unsupported protocols fail. Unapproved code stays inactive. (verification: archive and runtime tests)
- AC4 — Legacy placements fail. A summary alone adds no panel. Explicit Git and GitHub controls work after installation. (verification: declaration tests and packaged trial)

## Risks

An unpublished fixture may need rebuilding in a fresh trial profile. A sample that passes structural validation still needs a valid server export, a signed catalog entry and user approval to run.
