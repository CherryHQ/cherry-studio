# Agent Note: One first-release contract for official plugins

Status: implemented

English | [中文](2026-12-28-official-plugin-contract-v1.zh.md)

The [online update decision](../architecture/2026-12-29-official-plugin-online-updates.md) accepts compatible schema tags within the same major version. The server entry, explicit slots and offline validation remain required.

## Problem

The generated example once passed packaging with an entry that the installer rejected. A server could also receive a panel it never requested. The first release needs a single entry format and explicit placement.

## Current behavior and evidence

At `26f0e0cdee7a`, the example uses `native.ui`. A hosted MCP declaration also passes packaging. The installer refuses both. A Worker declaring SDK `^1.0.0` fails even on SDK 1.3. A legacy summary with a route creates a `page` panel. On 2026-12-28 the public distribution had an empty catalog branch, no schema tags and no public npm package for either plugin. The last released desktop has no installer. Until the next release, the development build shares its version number.

## Bounded context and domain model

A release binds a plugin ID and package version to archive bytes. The extension schema describes those bytes. The host SDK and desktop ranges determine which hosts can use them. A running server declares placements for its activation. A Worker can update content in an existing placement.

## Ownership and boundaries

[Distribution](../architecture/2026-12-18-official-plugin-distribution-and-server.md) owns package shape and proof of origin. [Worker admission](../architecture/2026-12-27-plugin-slot-web-worker.md) owns slot validation. [Host extensions](../architecture/2026-12-28-plugin-host-extensions.md) own placement. [Git](../architecture/2026-12-28-git-official-package.md) owns repository operations. Only their pre-release version and format decisions change here.

## Invariants

The CLI and host use the same offline manifest validator. Inspection never runs the payload. Catalog signatures, integrity, revocation, consent, update recovery and [community preview isolation](../architecture/2026-12-26-community-plugin-distribution.md) remain independent checks.

## Lifecycle, failure, and recovery

Packing rejects unsupported declarations. A compatible host verifies the signed release before installation. After enablement it publishes explicit slots. A slot without a Worker uses the validated GenUI fallback. Invalid entries fail admission. Authors rebuild unpublished fixtures without migrating user data.

## Falsifiable assumptions and revisit conditions

Check public tags, catalog and npm identities again before publication. If a prior release exists, preserve its bytes and version and review compatibility before changing the contract.

## Alternatives considered

Lowering the manifests alone leaves the Worker gate and obsolete sample intact. Keeping implicit placements would require authors to understand two sets of defaults.

## Decision

The official v1 extension requires a server entry and rejects `native.ui` and hosted MCP declarations. Optional Workers use the same schema and require `ui.worker`, protocol 1, a slot ID and the matching entry. The marker belongs to the signed digest. It grants no host operation. The server declares `panel` and `launchpad` independently. Both use the [single page entry](2026-12-30-official-plugin-page-entry.md).

## Compatibility and migration

Both unpublished packages start at `1.0.0` and target SDK `^1.0.0`. Their desktop range is unchanged. The isolated trial uses the repository version. Only hosts with the installer evaluate these ranges. The private SDK package version, upstream Agent Plugins 1.1.0 schema, community inspection, worktrees and caches stay unchanged.

## Consequences

Development fixtures using `label` on a slot or a `routes` table must switch to `labelKey` and explicit placements. A structurally valid example still needs a server export, a signed catalog entry and user approval. Page CSS stays inside the WebView.

## Verification

- AC1 — `verifyOfficialRelease` accepted locally signed Git, GitHub and GitHub Worker archives on SDK 1.0.0 with the repository version. It rejected SDK 0.9.0, SDK 2.0.0 and desktop 3.0.0.
- AC2 — `schemas.test.ts` and `package.test.ts` check the generated server example and reject official UI and hosted entries. `community.test.ts` retains read-only preview.
- AC3 — Manifest and archive tests reject mismatched Worker markers, paths and protocols. `PluginManagerService.test.ts` checks fallback and activation with the verified archive.
- AC4 — `SurfacePublication.test.ts` rejects implicit placements and keeps a summary independent. `PluginSurfaceSlots.test.tsx` checks separate titles. The [isolated trial](../../../../scripts/official-plugins/trial.sh) installed Git and GitHub, exercised their controls and recovered the session after restart.
