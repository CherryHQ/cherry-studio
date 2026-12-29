# Agent Note: Updating official plugins independently of Cherry Studio

Status: proposed

English | [中文](2026-12-29-official-plugin-online-updates.zh.md)

## Problem

A user reviewing PR 42 wants a GitHub plugin fix without upgrading Cherry Studio or Git. They need to see the update, choose whether to install it and know when it takes effect. Switch an idle plugin in place when safe. Preserve running clones and unsaved reviews.

## Current behavior and evidence

At `001c222ca864`, changing only the [GitHub manifest](../../../../plugins/github/plugin.json) version from `1.0.0` to `1.1.0` passes the [offline parser](../../../../src/main/features/plugins/package/official/manifest.ts). Adding `extensions["com.cherryai.github"]` leaves the host projection unchanged. Adding `metadata` inside `com.cherryai.studio` or changing just the nested schema tag to `schema-v1.0.1` fails.

The [catalog client](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts) already filters compatible releases. The [manager](../../../../src/main/features/plugins/PluginManagerService.ts) drops installed IDs and the [IPC handler](../../../../src/main/ipc/handlers/plugin.ts) forces `installOnly: true`. The [restart test](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts) stages an update by calling the manager directly. [Activation](../../../../src/main/features/plugins/package/official/OfficialActivation.ts) picks it up during recovery. The [loader](../../../../src/main/features/plugins/package/official/runtime.ts) receives explicit Worker approval only in the isolated trial.

The [preview](../../../../src/shared/ipc/schemas/plugin.ts) shows `hostAccess`, but the loader does not pass that list to the registry. Hook registration checks the server module’s own declaration. Git and GitHub both currently declare `agent.context.provide` in both places.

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
| Activation and [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) | Stop new calls, release the old generation, prepare registrations privately and publish committed ones. The [window host](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md) retires views and action bindings. |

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
  Gate -->|Busy or restart needed| Wait[Defer update]
  Wait -->|Retry or restart| Gate
  Gate -->|Live switch allowed| Drain[Retire old generation]
  Gate -->|Clean start| Trial[Prepare privately and revalidate]
  Drain -->|Released| Trial
  Drain -->|Cleanup failed| Stop[Stop dispatch and recover]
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

## Proposal

### Keep the install contract small

Keep the upstream root and the [first-release format](../../implemented/simplification/2026-12-28-official-plugin-contract-v1.md). Validate identity, version, engines, executable entries, requested host access and Worker protocol offline. Accept compatible minor and patch tags of the known Cherry schema major at the canonical repository and path. Never fetch a schema during installation. Reject unknown execution fields, unknown requested privileges, unsupported majors and missing requirements. Keep optional author data in sibling extension namespaces. It confers no rights.

Use one semantic validator for CLI, publishing and installation. Reject malformed or unsatisfiable ranges, report the offending JSON Pointer and distinguish an incompatible target from an invalid package. The generated schema alone currently accepts SDK `1.2.3.4`. A release requiring a new host API must raise its engine minimum. An optional feature can check for the API at runtime and omit its contribution on older hosts.

Register RPC, providers, hooks and explicit slot contributions in `setup(ctx)`. Adding a PR action, changing a WebView layout or composing existing GenUI components needs only a plugin release. A new native slot or host API requires host support. Hosted MCP would first need a host adapter for scoped registration and per-Agent mounting. This proposal keeps the existing rejection of official manifest `mcpServers` and leaves community preview unchanged.

### Offer an update to an installed plugin

Preserve [first-install consent](../../implemented/architecture/2026-12-28-plugin-host-extensions.md). On a catalog check, compare eligible versions with the installed official version, including disabled plugins. Show the highest newer match, size and current version. Keep initial installation and update distinct in IPC. Main must reject a stale base, a duplicate pending update, a downgrade or a change of source. Do not download automatically.

Show access changes and expected activation timing before the user confirms the update. Bind the short-lived preview to its window, base, candidate and access digest. Reuse only still-granted access. Require explicit consent for additions and drop removed access on commit. Refusal keeps the eligible base. A disabled plugin stays disabled. Uninstall invalidates previews and pending work.

### Switch a complete release

The [existing release process](../../../../docs/dev/references/plugin/publishing.md) may publish one signed approval file alongside the catalog. The catalog remains readable by clients that reject unknown fields. Bind the file to the current catalog sequence, and each decision to the plugin ID, version and archive digest. Verify it with the pinned key. A declaration in the package cannot approve itself.

Review live replacement and [Worker execution](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) independently. Missing, stale or invalid evidence denies only the corresponding option. Without live approval, use restart activation. Without Worker approval, render the validated static GenUI document.

Switch live only when both releases have approval, the host can track all resources and no work or edits would be lost. Otherwise show “Update pending” with the reason and offer retry or restart. After releasing the old instance, reuse the startup path. Prepare privately without exposing hooks, sending business events or making irreversible writes. Revalidate, commit and publish across windows. Show the version as active only after publication. Restore a destination only after a fresh read confirms the same target.

## Compatibility and migration

Expose the existing restart path through the update UI first, then enable live switching for reviewed releases. Once a desktop build supports these operations, compatible plugins can ship independently. Preserve existing signed bytes, installation rows, pending descriptors and immutable schema tags. Clients predating this change keep their original limits. A development build number alone cannot establish installer availability.

The [distribution decision](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) still owns signing, offline recovery and revocation. Retain restart-only switching and the first-release URL check until each replacement ships.

## Acceptance criteria

- AC1 — On one desktop build, GitHub `1.0.0` offers compatible `1.1.0` even when a newer release requires another SDK. Git stays installed at its own version. No package is fetched before Download. (verification: installer owner, packaged Electron with a signed fixture catalog)
- AC2 — CLI and host accept compatible schema patches and sibling metadata, reject unknown executable entries and unsatisfiable version ranges, and point a missing `hostAccess` at that field. Inspection runs no entry. (verification: packaging owner, schema and archive fixtures)
- AC3 — After a confirmed update and restart of the same build, the new RPC action works. An undeclared protected hook, denied access and a stale-generation call produce no host effect. (verification: SDK owner, registry and installer integration)
- AC4 — Cancellation, competing windows, changed grants and an intervening uninstall cannot apply a stale update. Declining extra access preserves the eligible base. Updating a disabled plugin starts no code until explicit enablement. (verification: installation owner, IPC and SQLite integration)
- AC5 — With both approvals, two windows use the updated GitHub page and Worker without restarting Cherry Studio. A late PR 42 click cannot act on PR 17. Repeated switches leave one active GitHub registration and no old Workers. (verification: UI owner, packaged Electron)
- AC6 — An approved update waits for a running clone or unsaved review. Without live approval, toggling the plugin off and on cannot switch versions in place. A mismatched Worker approval leaves the static document. (verification: runtime owner, packaged Electron)
- AC7 — Interrupting drain, trial, commit or publication recovers one eligible version or a visible fault. An expired catalog defers the update. A revoked base never resumes and an accepted command runs at most once. (verification: activation owner, fault injection and offline restart)
- AC8 — Older clients can still read a renewed catalog. Approval from a previous sequence or another archive enables neither live replacement nor Worker execution. A valid approval for one grants only that option. (verification: publishing owner, signed fixtures)

## Risks

A trusted server may hold resources outside the registry. Default to restart when teardown is uncertain. Catalog renewal must carry forward only approvals still valid for those exact archives. If the approval file lags behind, live switching and Workers may be temporarily unavailable. Archive verification remains mandatory.
