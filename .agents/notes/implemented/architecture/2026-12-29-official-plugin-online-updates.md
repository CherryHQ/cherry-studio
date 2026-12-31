# Agent Note: Updating official plugins independently of Cherry Studio

Status: implemented

English | [中文](2026-12-29-official-plugin-online-updates.zh.md)

## Problem

A user reviewing PR 42 wants a GitHub plugin fix without upgrading Cherry Studio or Git. They need to see the update, choose whether to install it and know when it takes effect. Switch an idle plugin in place when safe. Preserve running clones and unsaved reviews.

## Current behavior and evidence

At `001c222ca864`, changing only the [GitHub manifest](../../../../plugins/github/plugin.json) version from `1.0.0` to `1.1.0` passes the [offline parser](../../../../packages/agent-plugin-format/src/manifest.ts). Adding `extensions["com.cherryai.github"]` leaves the host projection unchanged. Adding `metadata` inside `com.cherryai.studio` or changing just the nested schema tag to `schema-v1.0.1` fails.

At that revision the [catalog client](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts) filtered compatible releases, but the [manager](../../../../src/main/features/plugins/PluginManagerService.ts) removed installed IDs and the [IPC handler](../../../../src/main/ipc/handlers/plugin.ts) forced `installOnly: true`. The [restart test](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts) bypassed IPC to stage an update. Only the isolated trial supplied Worker approval.

The [preview](../../../../src/shared/ipc/schemas/plugin.ts) showed `hostAccess`, but the loader did not pass that list to the registry. Hook registration relied on the server declaration. Git and GitHub declared `agent.context.provide` in both places, masking the missing check.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Release | Plugin ID, version and immutable archive digest. The same desktop can accept many releases. |
| Installation | One profile's committed release and enablement choice for a plugin. It outlives every running instance. |
| Update | One candidate bound to the installed digest the user saw and the access they reviewed. An offer leaves the installation untouched. |
| Activation | One generation serving all calls, pages, Workers and contributions from a single release. A new generation invalidates the old handles. |

Publishing advances the signed catalog. Updating changes the installed release. A live switch completes that update in the running desktop process. Restarting the same desktop build remains a valid way to finish an update.

## Ownership and boundaries

| Owner | Writes and consumers |
| --- | --- |
| Publisher | Publishes an immutable package, compatible engine ranges, signed catalog record and any explicit execution approvals. The host verifies them. |
| Plugin author | Owns business logic, bundled pages, styles and registrations through [`setup(ctx)`](../../../../packages/plugin-sdk/src/server/index.ts). The host owns the available APIs and slot types. |
| Plugin manager | Selects offers, binds consent to a window and base, serializes changes by plugin ID and owns the installation commit. Windows display its state. |
| Activation and [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) | Stop new calls, release the old generation, prepare registrations privately and publish committed ones. The [window host](2026-12-27-plugin-ui-surfaces.md) retires views and action bindings. |

## Invariants

1. Only an explicitly selected, newer, compatible official release may replace the observed base. One installation has at most one approved candidate and one published generation. Neither checking for updates nor downloading a preview runs plugin code.
2. Verify the catalog signature, freshness, revocations, minimum safe version, archive integrity, identity, engine ranges and requested access before admission. Recheck before commit. Only a previously enabled, committed release can resume from an expired checkpoint.
3. The host checks mediated operations against the current declaration, actual grants, policy, resource and generation at registration and dispatch. A matching capability digest alone cannot grant access. Trusted in-process code retains its existing trust boundary.
4. Never mix releases, replay an accepted write or transfer an action to a new target. Keep user settings, Agent history, worktrees and independent Git installations intact.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Check[Check signed catalog] -->|Newer compatible release| Offer[Show available update]
  Offer -->|User requests download| Preview[Verify package and compare access]
  Preview -->|Cancelled or stale| Discard[Discard preview]
  Preview -->|User confirms| Pending[Approved candidate]
  Pending -->|Disabled| Enable[Wait for explicit enablement]
  Pending -->|Enabled| Gate{Recheck eligibility}
  Enable -->|User enables| Gate
  Gate -->|Busy, expired or restart needed| Wait[Defer update]
  Gate -->|Base revoked| Stop[Stop dispatch and recover]
  Wait -->|Retry or restart| Gate
  Gate -->|Live switch allowed| Drain[Retire old generation]
  Gate -->|Clean start| Trial[Prepare privately and revalidate]
  Drain -->|Released| Trial
  Drain -->|Cleanup failed| Stop
  Trial -->|Healthy| Commit[Commit installation]
  Trial -->|Failed after code ran| Stop
  Commit --> Publish[Publish new generation]
  Publish -->|Failed| Stop
  Publish -->|Ready| Active[Show new active version]
```

Recheck the installed digest, grants and release eligibility under the plugin lock before switching. Discard stale previews. An expired catalog defers admission. If a clone is running or a page has edits, keep the eligible version active and let the user retry. Treat an unknown page state as busy. Revocation takes priority over waiting.

A clean start means no version of this plugin has executed in this process. Disabling and re-enabling a previously active plugin still requires the live switch checks. Pause new calls across windows and check for work that started during the idle check. If busy, reopen dispatch for the eligible base and defer. If still idle, invalidate old action approvals, close pages, terminate Workers and await disposal. A cleanup timeout leaves dispatch closed until recovery.

Reuse the existing `pending.json` phases. Mark `trial` before executing candidate code. On interruption the committed installation decides recovery. With the old row and an interrupted trial, discard the candidate and revalidate the base on clean startup. With the new row, finish cleanup and recover that version. A failure after native code ran requires a clean process before retry. If neither version is admissible, leave the plugin unavailable and explain why.

## Falsifiable assumptions and revisit conditions

[GitHub](../../../../plugins/github/src/identity.ts) and [Git](../../../../plugins/vcs/src/server/index.ts) embed the manifest version in the server. Even a page edit can change server bytes. If repeated switches leave a listener, subprocess, operation or actionable old view alive, withdraw live eligibility for that release. If a required feature cannot be expressed through the advertised SDK, raise its minimum version before publication.

## Alternatives considered

Requiring a restart for every update simplifies recovery but interrupts routine UI fixes. Replacing only HTML or Worker files can pair a new view with old actions. Accepting arbitrary execution fields hides author mistakes. Enumerating every plugin command in the desktop forces a host release for ordinary business changes.

## Decision

### Keep the install contract small

Keep the upstream root and the [first-release format](../simplification/2026-12-28-official-plugin-contract-v1.md). Validate identity, version, engines, executable entries, requested host access and Worker protocol offline. Accept compatible minor and patch tags of the known Cherry schema major at the canonical repository and path. Never fetch a schema during installation. Reject unknown execution fields, unknown requested privileges, unsupported majors and missing requirements. Keep optional author data in sibling extension namespaces. It confers no rights.

Use one semantic validator for CLI, publishing and installation. Reject malformed or unsatisfiable ranges, report the offending JSON Pointer and distinguish an incompatible target from an invalid package. The generated schema alone currently accepts SDK `1.2.3.4`. After the first release, a plugin requiring a newer host API must raise its engine minimum. An optional feature can omit its contribution on older released hosts.

The [first-release decision](../simplification/2026-12-29-plugin-contribution-declarations.md) defines a single registration contract for the unreleased SDK and packages. It moves hook failure policy to the tap while keeping protected access in the manifest and enforcing it at runtime.

`setup(ctx)` registers RPC, providers, hooks and explicit slot contributions. It registers hosted servers through `ctx.registerMcpServer`. Adding a PR action, changing a WebView layout or composing existing GenUI components needs only a plugin release. A new native slot or host API requires host support. The [hosted MCP decision](./2026-12-29-official-plugin-hosted-mcp.md) applies these update rules to runtime registration and per-Agent mounts. Official manifests still reject `contributes.mcpServers`. Community preview remains unchanged.

### Offer an update to an installed plugin

The [update delivery proposal](../../proposed/architecture/2026-12-31-official-plugin-update-delivery.md) adds scheduled discovery and notifications. It removes separate Worker consent and approval, and automates live approval. This decision retains ownership of offer selection, confirmation of other host permissions, activation and recovery.

Preserve [first-install consent](2026-12-28-plugin-host-extensions.md). On a catalog check, compare eligible versions with the installed official version, including disabled plugins. Show the highest newer match, size and current version. Keep initial installation and update distinct in IPC. Main must reject a stale base, a duplicate pending update, a downgrade or a change of source. Do not download automatically.

The [installer](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts) binds `plugin.official.preview_update` to the installed version and digest. Only `plugin.official.confirm_update` can stage that preview. The [settings panel](../../../../src/renderer/pages/extensions/plugins/OfficialPluginSettings.tsx) reads pending state from the installation and retries without downloading a second copy.

Show access changes and expected activation timing before the user confirms the update. Bind the short-lived preview to its window, base, candidate and access digest. Reuse only still-granted access. Require explicit consent for additions and drop removed access on commit. Refusal keeps the eligible base. A disabled plugin stays disabled. Uninstall invalidates previews and pending work.

The installed package records what the user accepted. Per-plugin opt-outs in `plugin.official.denied_access` can only narrow that set. Main checks the [effective grant](../../../../src/main/features/plugins/package/official/access.ts) for protected hooks and host calls. A renderer RPC must name its activation generation.

### Switch a complete release

The [existing release process](../../../../docs/dev/references/plugin/publishing.md) publishes a separately signed `approvals.json` alongside the catalog. The catalog remains readable by clients that reject unknown fields. Bind the file to the current catalog sequence, and each decision to the plugin ID, version and archive digest. Verify it with the pinned key. A declaration in the package cannot approve itself.

Review live replacement and [Worker execution](2026-12-27-plugin-slot-web-worker.md) independently. Missing, stale or invalid evidence denies only the corresponding option. Without live approval, use restart activation. Without Worker approval, render the validated static GenUI document.

The [client](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts) keeps approvals in memory and rechecks them even on a catalog HTTP 304. [Activation](../../../../src/main/features/plugins/package/official/OfficialActivation.ts) revalidates active packages on refresh. A Worker grant change refreshes mounted slot documents without replacing the server or reassigning page selections.

Switch live only when both releases have approval, the host can track all resources and no work or edits would be lost. Otherwise show “Update pending” with the reason and offer retry or restart. After releasing the old instance, reuse the startup path. Prepare privately without exposing hooks, sending business events or making irreversible writes. Revalidate, commit and publish across windows. Show the version as active only after publication. Restore a destination only after a fresh read confirms the same target.

## Compatibility and migration

This host accepts compatible plugins independently of the desktop release cycle. Existing signed bytes, installation rows, pending descriptors and immutable schema tags remain valid under the same eligibility rules. The new generated contract uses `schema-v1.1.0`. Git and GitHub keep their SDK ranges. GitHub requests `ui.worker` for its summary. A user updating from a server-only package must approve the added permission. Older clients retain their previous limits. A development build number alone cannot establish installer availability.

The [distribution decision](2026-12-18-official-plugin-distribution-and-server.md) still owns signing, offline recovery and revocation.

## Consequences

A trusted plugin can hold resources outside the registry. Untracked providers require a restart, and every open plugin page counts as busy because the host cannot reliably identify unsaved edits. Users can close the page and retry. A delayed approval can temporarily remove interaction. A verified catalog revocation still takes effect when the approval request times out.

## Verification

- AC1 — `trial.sh --updates` offered GitHub 1.1.0 ahead of incompatible 1.2.0. Only Download fetched the tarball. Git stayed at 1.0.0.
- AC2 — `officialManifest.test.ts`, `officialArchive.test.ts` and `schemas.test.ts` exercised canonical v1 tags, sibling metadata, rejected entries, missing `hostAccess`, invalid ranges and inspection without execution.
- AC3 — `PluginManagerService.test.ts`, `hostApi.test.ts` and `PluginHostIntegration.test.tsx` exercised the new RPC after restart and blocked undeclared hooks, denied host calls and obsolete handles.
- AC4 — `PluginManagerService.test.ts` and `ExtensionsCenter.test.tsx` covered cancellation, competing senders, changed grants, uninstall, additional consent and deferred activation for disabled installations.
- AC5 — `trial.sh --updates` switched two windows to 1.1.0 and 1.3.0. Each showed matching page and Worker versions with one registration. The previous PR 42 action failed after PR 17 replaced it.
- AC6 — `trial.sh --updates` preserved an unsaved selection, waited for clone cancellation and kept 1.4.0 pending across disable and enable. After restart the static slot regained interaction when the matching approval arrived.
- AC7 — `PluginManagerService.test.ts` injected drain, trial, commit and publication failures and exercised expiry and revocation. `trial.sh --verify` recorded one approved creation across crash recovery and offline restart.
- AC8 — The `b6f6a4bcfdbe` catalog verifier accepted renewed Git and GitHub catalogs. `release.test.ts` and `officialDownload.test.ts` checked separate flags, stale sequences, wrong archives and revocation despite a late approval timeout.
