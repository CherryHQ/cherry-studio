# Agent Note: Read about official plugins in Discover before downloading

Status: implemented

English | [中文](2026-12-30-official-plugin-discovery.zh.md)

## Problem

Before installing GitHub, a user needs to know what it does, whether it requires the GitHub CLI, which permissions it requests and what changed since the installed version.

## Current behavior and evidence

[Discover](../../../../src/renderer/pages/marketplace/MarketplacePlugins.tsx) lists compatible official releases. [Install Plugin](../../../../src/renderer/components/extensions/InstallExtensionDialog.tsx) accepts manual sources. A read-only [manifest preview](../../../../src/main/features/plugins/package/parser.ts) can describe a plugin before package admission.

## Bounded context and domain model

A plugin root is the directory containing `plugin.json`, whether in a monorepo or an independent repository. A manifest describes a plugin. A release identifies immutable npm bytes. A listing pairs a version with its online guide. The current installation determines which actions are available.

## Ownership and boundaries

Official and community authors keep English and Chinese guides and release notes next to the manifest. Both use the same directory check. Official publishing records the actual source directory in npm repository metadata. [Community distribution](../architecture/2026-12-26-community-plugin-distribution.md) retains its independent review and execution policy. [Host extensions](../architecture/2026-12-28-plugin-host-extensions.md) own permission review. [Online updates](../architecture/2026-12-29-official-plugin-online-updates.md) own eligibility, grants and activation.

## Invariants

- Publishing a new version requires readable instructions and a nonempty entry for that version before npm publication.
- Only the signed catalog selects the official release and source commit. Main checks the exact npm version, identity and integrity before using a relative plugin directory. The host fixes the repository, hosts and filenames.
- The preview accepts a standalone manifest without a distribution record. It cannot assign official status, load code, request local files or grant permissions. Only user actions open external links. The installer verifies the actual package and asks for consent separately.

## Lifecycle, failure, and recovery

A directory check accepts either channel’s manifest and checks the same four sibling documents. The official publisher runs it before building and before npm publication. The release carries a source directory and commit. No Markdown enters the archive, signing payload or distribution branch. Renewal and revocation remain independent of the working tree’s documents.

For each selected version, main reads the localized README, `plugin.json` and optional `src/assets/icon.svg` at the same commit. A mismatched manifest identity or version hides the preview. Missing documents, metadata and logos degrade independently. The README contributes only plain text, with no embedded media. Refresh retries failed reads. An invalid signed catalog yields no offers. A cancelled download review discards its credentials even on a late response.

## Falsifiable assumptions and revisit conditions

There are few official plugins. If per-release metadata and README requests delay browsing, measure before adding a summary index. Revisit the fixed source repository if a different publisher becomes eligible for official status.

## Alternatives considered

Downloading the tarball transfers code before user intent. The default branch can describe a later release. A central document directory separates authors from their own files. Inferring source folders from IDs fails for Git, whose implementation lives in `plugins/vcs`.

## Decision

The flat list in **Extensions → Plugins → Get More** shows the cached catalog while refreshing in the background on entry. The official source supplies the badge on each card. Select a card to inspect its manifest. The [details view](../../../../src/renderer/pages/marketplace/MarketplacePluginDetails.tsx) accepts display fields, engine requirements and requested permissions independently of any install action. The manual dialog retains URL, folder and file installation.

The manifest supplies the display name. The README supplies a fallback heading and a short introduction. Chinese locales use `README.zh.md` and `CHANGELOG.zh.md`. Other locales use English. Each document links to its counterpart. Both histories cover the same versions in descending order, starting at the manifest version. Only Download requests the archive. The permission review uses the downloaded package’s display name when available. New installations start disabled.

## Compatibility and migration

Existing catalogs, archives, approval files, installed data and grants remain valid. Git and GitHub keep the documents next to their manifests. Old archives need no repackaging. The [distribution contract](../architecture/2026-12-18-official-plugin-distribution-and-server.md) continues to govern package verification.

## Consequences

Authors update both histories with each release. Metadata reads are time- and size-bounded. Cards show the source tag, version and size. The plugin ID serves as the label only when no name is available. Only official releases currently populate the plugin tab. Previewing standalone metadata adds no subscription or installation channel.

## Verification

- AC1 — `scripts/official-plugins/reproduce.test.sh` validated official and standalone community roots and rejected missing documents, blank entries and conflicting versions.
- AC2 — [Distribution rehearsal](https://github.com/CherryHQ/cherry-studio/pull/31201/artifacts/1) rebuilt Git and GitHub twice with no Markdown in the archives. npm metadata and the catalog retained the directory and commit across retries and renewal.
- AC3 — `PluginManagerService.test.ts` checked the exact read set, revoked release filtering, identity mismatches and missing or oversized resources. `parser.test.ts` read a third-party manifest without a package or a supported engine.
- AC4 — `MarketplacePage.test.tsx` verified localized details, search, explicit documentation links and a read-only preview without official status. `ExtensionsCenter.test.tsx` checked the manual dialog. The Electron trial matched both logos to the built assets and opened details without requesting archives.
- AC5 — `scripts/official-plugins/trial.sh --verify` and `--updates` exercised cancellation, disabled installation, separate enablement, live updates and restart. Renderer tests required fresh consent for expanded access.
