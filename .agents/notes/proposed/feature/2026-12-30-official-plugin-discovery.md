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

Plugin maintainers own the name and summary in `plugin.json`, usage in `README.md` and release history in `CHANGELOG.md`. The publisher verifies these inputs and signs a separate listing. Main selects compatible releases and verifies their listings. Discover renders the text and requests actions. [Host extensions](../../implemented/architecture/2026-12-28-plugin-host-extensions.md) still own placement and permission review. [Online updates](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md) still own grants, version eligibility and activation.

## Invariants

- Publishing a new version requires readable instructions and a nonempty entry for that version before npm publication.
- A listing must match the signed release ID, version, source commit and archive integrity. It cannot add a release, grant permission or name a download URL.
- Reading Markdown cannot execute HTML, load remote media, start an install or enable a plugin.

## Lifecycle, failure, and recovery

The publisher validates both files before building, then publishes the signed listing with the catalog in one commit and checks public bytes. Retrying the same release preserves the catalog sequence. Renewal and revocation do not depend on the current README.

Discover asks main for verified releases. A missing, oversized, stale or corrupt listing leaves only verified release facts visible. Refresh retries the read. A failed catalog check yields no offers. Cancelling a download review discards its preview, even if the response arrives late.

## Falsifiable assumptions and revisit conditions

There are few official plugins. If bounded parallel listing reads delay browsing, measure the cost before splitting out a summary index. If a release needs long or translated histories, revisit the document size and language selection separately from executable admission.

## Alternatives considered

Downloading the tarball to read a README moves code transfer before user intent. Reading the default branch can describe unreleased behavior. Inlining prose in the strict catalog consumes space reserved for revocations and breaks older readers.

## Proposal

Add **Plugins** to Discover. Search by name, ID or summary and read the README and version history from a card. Keep URL, folder and file installation in the manual dialog. Keep management and individual update checks in Plugins.

Publish one bounded signed document per release on the distribution branch. Use the existing signing key with a distinct document type. Include the manifest display fields and the two Markdown documents. Validate newest-first version headings against the manifest. Fetch documents only for browsing. Explicit Download opens the existing permission review. Installation starts disabled.

## Compatibility and migration

Existing catalogs, archives, approval files, installed data and grants remain valid. Git and GitHub supply the initial documents for their next releases. Old archives need no repackaging. The [distribution contract](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) continues to govern package verification.

## Acceptance criteria

- AC1 — Missing documents, empty release notes and mismatched versions fail before npm. Git and GitHub pass with the checked-in documents (verification: release tests)
- AC2 — Publication and retry yield verifiable release-bound listings. Renewal and revocation preserve existing documents (verification: isolated distribution rehearsal)
- AC3 — An invalid listing cannot impersonate another version or change eligibility. Loading release information requests no tarball (verification: main tests)
- AC4 — Discover searches plugin cards and shows the selected README and release history safely. Installed plugins remain readable. The manual dialog only accepts manual sources (verification: renderer tests)
- AC5 — A user can cancel, review, install, enable and update from the new flow. Additional permissions still require approval (verification: isolated Electron trial and renderer tests)

## Risks

A distribution mirror may briefly return an older listing. Binding each document to the selected release and falling back to verified facts limits the effect to missing text. The Markdown renderer must keep external content inert even for signed text.
