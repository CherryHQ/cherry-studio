# Agent Note: Read about official plugins in Discover before downloading

Status: proposed

English | [中文](2026-12-30-official-plugin-discovery.zh.md)

## Problem

Before installing GitHub, a user needs to know what it does, whether it requires the GitHub CLI and what changed since the installed version. The manual installer currently answers none of these questions.

## Current behavior and evidence

At `d868cebcf134`, [Discover](../../../../src/renderer/pages/marketplace/MarketplacePage.tsx) lists skills, agents and MCP servers. [Install Plugin](../../../../src/renderer/components/extensions/InstallExtensionDialog.tsx) presents official releases beside local sources. [Offers](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts) carry an ID, version, byte length and optional update base. The package manifest is inside the download.

## Bounded context and domain model

A plugin root is the directory containing `plugin.json`, whether it belongs to a monorepo or to an independent author. A release identifies immutable npm bytes. Its online guide describes that version. The available action depends on the current installation. Users can read about installed versions without initiating an update.

## Ownership and boundaries

Official and community authors keep English and Chinese guides and release notes next to the manifest. Both use the same directory check. Official publishing records the actual source directory in npm repository metadata. [Community distribution](../../implemented/architecture/2026-12-26-community-plugin-distribution.md) retains its independent review and execution policy. [Host extensions](../../implemented/architecture/2026-12-28-plugin-host-extensions.md) own permission review. [Online updates](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md) own eligibility, grants and activation.

## Invariants

- Publishing a new version requires readable instructions and a nonempty entry for that version before npm publication.
- Only the signed catalog selects the official release and source commit. Main checks the exact npm version, identity and integrity before using a relative plugin directory. The host fixes the repository, hosts and filenames.
- Reading the summary executes no HTML, loads no embedded media and grants no capabilities. Only an explicit click opens an external document.

## Lifecycle, failure, and recovery

A directory check accepts either channel’s manifest and checks the same four sibling documents. The official publisher runs it before building and before npm publication. The release carries a source directory and commit. No Markdown enters the archive, signing payload or distribution branch. Renewal and revocation remain independent of the working tree’s documents.

Discover asks main for compatible releases. Missing, oversized, malformed or unreachable introductions fall back to verified release facts. Refresh retries the read. A failed catalog check yields no offers. Cancelling a download review discards its preview, even if the response arrives late.

## Falsifiable assumptions and revisit conditions

There are few official plugins. If per-release metadata and README requests delay browsing, measure before adding a summary index. Revisit the fixed source repository if a different publisher becomes eligible for official status.

## Alternatives considered

Downloading the tarball transfers code before user intent. The default branch can describe a later release. A central document directory separates authors from their own files. Inferring source folders from IDs fails for Git, whose implementation lives in `plugins/vcs`.

## Proposal

Add **Plugins** to Discover. Search by name, ID or summary and open the README or history for the selected release online. Keep URL, folder and file installation in the manual dialog. Keep management and individual update checks in Plugins.

Use the title and first paragraph of `README.md` for the introduction. Require newest-first `## <version>` sections in `CHANGELOG.md` with the manifest version first. Chinese locales use `README.zh.md` and `CHANGELOG.zh.md`. Other locales use English. Each document links to its counterpart. Both histories cover the same versions. Only browsing reads introductions. Explicit Download opens the existing permission review. Installation starts disabled.

## Compatibility and migration

Existing catalogs, archives, approval files, installed data and grants remain valid. Git and GitHub supply the initial documents for their next releases. Old archives need no repackaging. The [distribution contract](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) continues to govern package verification.

## Acceptance criteria

- AC1 — Official and community plugin roots pass the same bilingual checks. Missing files, empty notes or conflicting versions fail before official npm publication (verification: release and community tests)
- AC2 — Archives carry no marketplace documents. Official repository metadata and the catalog identify the source directory and commit across retry and renewal (verification: isolated distribution rehearsal)
- AC3 — Main reads introductions only for selected releases. Unavailable documents or mismatched npm data cannot change eligibility. Browsing never requests a tarball (verification: main tests)
- AC4 — Discover searches plugin cards and links to the selected commit’s README and history in the user’s language. Installed plugins remain readable. The manual dialog only accepts manual sources (verification: renderer tests)
- AC5 — A user can cancel, review, install, enable and update from the new flow. Additional permissions still require approval (verification: isolated Electron trial and renderer tests)

## Risks

Registry metadata and GitHub can be unavailable. Display fields have no authority over installation. Bound the reads and always show the verified ID, version and size so a name cannot obscure the download target.
