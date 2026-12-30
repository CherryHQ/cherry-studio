# Agent Note: Read about official plugins in Discover before downloading

Status: proposed

English | [中文](2026-12-30-official-plugin-discovery.zh.md)

## Problem

Before installing GitHub, a user needs to know what it does, whether it requires the GitHub CLI and what changed since the installed version. The manual installer currently answers none of these questions.

## Current behavior and evidence

At `d868cebcf134`, [Discover](../../../../src/renderer/pages/marketplace/MarketplacePage.tsx) lists skills, agents and MCP servers. [Install Plugin](../../../../src/renderer/components/extensions/InstallExtensionDialog.tsx) presents official releases beside local sources. [Offers](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts) carry an ID, version, byte length and optional update base. The package manifest is inside the download.

## Bounded context and domain model

A release identifies immutable npm bytes. A listing describes that release to a reader. An offer is the action available on this machine. A user with GitHub installed can still read its history when there is no upgrade. Only an eligible offer can start a download.

## Ownership and boundaries

Maintainers publish the README and change history under `plugins/marketplace/<pluginId>/` in the source repository. The release job checks both before npm publication. Main uses the signed release’s `sourceSha` and ID to read the README heading and summary. Discover shows the plain text and links to the full documents on GitHub. [Host extensions](../../implemented/architecture/2026-12-28-plugin-host-extensions.md) own permission review. [Online updates](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md) own eligibility, grants and activation.

## Invariants

- Publishing a new version requires readable instructions and a nonempty entry for that version before npm publication.
- Only verified catalog data selects the source commit and plugin ID. The host fixes the repository, document names and link destinations.
- Reading the summary executes no HTML, loads no embedded media and grants no capabilities. Only an explicit click opens an external document.

## Lifecycle, failure, and recovery

The publisher checks both files before building. The source commit already identifies the matching documentation. No Markdown enters the archive, signing payload or distribution branch. Renewal and revocation remain independent of the working tree’s documents.

Discover asks main for compatible releases. Missing, oversized, malformed or unreachable introductions fall back to verified release facts. Refresh retries the read. A failed catalog check yields no offers. Cancelling a download review discards its preview, even if the response arrives late.

## Falsifiable assumptions and revisit conditions

There are few official plugins. If per-release README requests delay browsing, measure the cost before adding a summary index. Revisit the GitHub links if releases ever come from another repository.

## Alternatives considered

Downloading the tarball transfers code before user intent. The default branch can describe a later release. Copying and signing prose separately duplicates the publication path. Inferring source folders from IDs fails for Git, whose implementation lives in `plugins/vcs`.

## Proposal

Add **Plugins** to Discover. Search by name, ID or summary and open the README or history for the selected release online. Keep URL, folder and file installation in the manual dialog. Keep management and individual update checks in Plugins.

Use the title and first paragraph of `README.md` for a short introduction. Require newest-first `## <version>` sections in `CHANGELOG.md` with the manifest version first. Only browsing reads introductions. Explicit Download opens the existing permission review. Installation starts disabled.

## Compatibility and migration

Existing catalogs, archives, approval files, installed data and grants remain valid. Git and GitHub supply the initial documents for their next releases. Old archives need no repackaging. The [distribution contract](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) continues to govern package verification.

## Acceptance criteria

- AC1 — Missing documents, empty release notes and mismatched versions fail before npm. Git and GitHub pass with the checked-in documents (verification: release tests)
- AC2 — Archives contain no marketplace documents. The published catalog identifies their exact source revision through retry and renewal (verification: isolated distribution rehearsal)
- AC3 — Main reads introductions only for selected releases. Unavailable documents cannot change eligibility. Browsing never requests a tarball (verification: main tests)
- AC4 — Discover searches plugin cards and links to the selected commit’s README and history. Installed plugins remain readable. The manual dialog only accepts manual sources (verification: renderer tests)
- AC5 — A user can cancel, review, install, enable and update from the new flow. Additional permissions still require approval (verification: isolated Electron trial and renderer tests)

## Risks

GitHub may be unavailable. The ID, version and size remain visible. Always show the plugin ID alongside the introduction so a name cannot obscure which package will be downloaded.
