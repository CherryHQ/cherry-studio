# Agent Note: Notify users of official plugin updates and switch eligible versions in place

Status: proposed

English | [中文](2026-12-31-official-plugin-update-delivery.zh.md)

## Problem

A user reviewing PR 42 can miss a GitHub fix until they visit Discover. When they choose to update, they need to know whether they can keep working, close a review and retry, or restart Cherry Studio. Publishing a fix should also deliver the interaction that passed review.

## Current behavior and evidence

[GitHub 1.1.1 recovery](https://github.com/CherryHQ/cherry-studio/actions/runs/52914011187) advanced the signed catalog from sequence 3 to 4. Both 1.1.0 and 1.1.1 contain the summary Worker. The verified sequence 4 approval list was empty. The host can offer 1.1.1 and render its static summary. Under that catalog, an app that has run 1.1.0 needs a restart to switch to 1.1.1.

[Startup](../../../../src/main/features/plugins/PluginManagerService.ts) refreshes trust for enabled installations. [Discover](../../../../src/renderer/pages/marketplace/MarketplacePlugins.tsx) and [plugin settings](../../../../src/renderer/pages/extensions/plugins/OfficialPluginSettings.tsx) request offers on demand. The [desktop updater](../../../../src/main/services/AppUpdaterService.ts) already publishes release notices. Plugin offers have no scheduled notification path.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Slot Worker | Code for one declared slot in an enabled, verified official package. It shares the lifetime of its [plugin generation](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md). |
| Live approval | Permission to replace an already running version in process. The publisher signs it for one catalog sequence, plugin ID, version and archive integrity value. |
| Update offer | One profile's installed digest and highest eligible newer release. A change to either invalidates the offer. |
| Update notice | One profile, plugin ID and target version. A notice records discovery. Opening or dismissing it leaves the offer available. |
| Pending update | The candidate the user confirmed against a particular installation and access set. Its activation can outlive the window that requested it. |

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| [Release workflow](../../../../.github/workflows/plugin-release.yml) | Verify the reviewed archive including its Worker. Sign the catalog and grant `live` only with evidence for that exact archive. |
| [Plugin manager](../../../../src/main/features/plugins/PluginManagerService.ts) | Schedule checks in main, reuse [offer selection](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts) and share one snapshot across windows. Own the decision to notify. |
| [Notification service](../../../../src/main/services/NotificationService.ts) | Apply existing center and OS preferences, persist eligible records and route clicks to the installed plugin. |
| [Activation](../../../../src/main/features/plugins/package/official/OfficialActivation.ts) and [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) | Decide when a confirmed update can run. Keep one generation serving the plugin across all windows. |

## Invariants

- Checking, notifying and opening a notice never fetch an archive, grant access, enable a plugin or confirm an update. Download and confirmation remain separate user actions.
- Enabling a verified official plugin includes its declared Worker. It grants no host operations. Check every action against the current slot, generation and permissions. Keep the validated static GenUI fallback available.
- An offer count reflects actionable updates. Reading a notice changes only the unread count. An approved candidate moves from available to pending until it takes effect or is discarded.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Check[Startup, scheduled or manual check] --> Verify{Fresh signed catalog?}
  Verify -->|No| Retry[Wait for a valid refresh]
  Verify -->|Yes| Select[Reconcile installed plugins and offers]
  Select -->|New offer| Show[Update sidebar and apply notification preferences]
  Show -->|Open| Detail[Recheck in plugin details]
  Detail -->|User chooses Download| Preview[Verify bytes, permissions and timing]
  Preview -->|Cancelled or stale| Discard[Discard preview]
  Preview -->|User confirms| Pending[Stage candidate]
  Pending -->|Disabled| Enable[Wait for explicit enablement]
  Pending -->|Enabled| Gate{Check activation}
  Enable --> Gate
  Gate -->|Clean start| Start[Prepare and commit verified candidate]
  Gate -->|Eligible and idle| Drain[Retire old generation]
  Drain -->|Released| Start
  Start -->|Published| Active[Show active version with declared slot Workers]
  Gate -->|Busy| Wait[Keep work intact]
  Wait -->|Retry when idle| Gate
  Gate -->|Restart required| Restart[Wait for user restart]
  Restart -->|Clean start| Gate
  Gate -->|Expired catalog| Retry
  Gate -->|Revoked| Stop[Reject revoked release]
  Drain -->|Cleanup failed| Restart
```

A pending update survives a failed catalog check. Revalidate the base and candidate before retry or startup. A revoked base stops serving immediately. A revoked candidate cannot replace an eligible base. Preserve the [online update recovery rules](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md) for expired checkpoints, interrupted trials and failed publication. Only show the new version as active once its registrations are visible.

## Falsifiable assumptions and revisit conditions

If a repeated switch leaves a process, provider reference, MCP call or old action alive, withdraw live eligibility for that archive. If background checks duplicate requests across windows or fetch metadata for unchanged installations, fix shared selection before increasing frequency. Revisit individual OS alerts if releases regularly arrive in batches.

## Alternatives considered

Keeping a Worker switch and signing a second decision for code already in the reviewed package left GitHub interactive only in the trial. A separate decision still matters when replacing a running server because it may own live resources. Replacing only the UI can pair new actions with an old server. Polling from each renderer would multiply requests and miss updates with all windows closed. Reusing the desktop release target would send plugin users to the application updater.

## Proposal

### Bind interaction to the verified package

Verify the [complete archive](../../../../src/main/features/plugins/package/official/trust.ts) before activation. Before publishing the generation, match every declared Worker to its slot ID, supported protocol and bounded self-contained entry. Validate the static fallback at read time. Keep the existing sandbox, action checks and failure fallback. Stop old Workers on disable, replacement, uninstall or revocation. Offline resume follows the same verified checkpoint rules as the server.

The v1 manifest marker `ui.worker` remains part of the signed digest. Exclude it from official marketplace permissions, installation consent, both sides of an update diff and installed settings. Reject attempts to toggle it through IPC. Preserve every other grant and denial. Community packages, model output and WebViews gain no execution rights.

### Qualify live replacement during publication

During a routine [Changesets release](../../implemented/process/2026-12-30-official-plugin-changesets.md), review Worker network and storage use with the package. Run checks without publishing credentials. The protected signing job verifies the source SHA and npm integrity against the artifact it lists.

Only grant `live` automatically after the packaged release passes repeated activation and disposal checks. Exercise two windows, open pages, in-flight commands and MCP calls, stale handles and cleanup of listeners and subprocesses. A synthetic version alone cannot qualify different bytes.

Missing live evidence requires a clean start for a running plugin. A failed required build, identity or integrity check still stops publication. Only the first listing of a new digest from the reviewed version PR can add live approval. Publish `catalog.json` and `approvals.json` together. Preserve eligible live decisions. Retry, replay and [recovery](../../implemented/bug-fix/2026-12-31-official-plugin-main-deployment.md) cannot restore a withdrawal. Reviewed `renew` can withdraw live replacement. Revoke a release to stop its code.

### Discover once and deliver through existing channels

For each profile with official plugins, compute offers after startup recovery. Reuse the existing catalog refresh or perform one if all installed official plugins are disabled. Schedule one check every four hours through [SchedulerService](../../../../src/main/core/scheduler/SchedulerService.ts). Share concurrent automatic and manual refreshes through the [catalog client](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts). Stop scheduling on shutdown. Keep manual checks available independently of desktop upgrades.

Reconcile against current installations before publishing results. Exclude uninstalled, built-in, community, incompatible, revoked and already pending entries. Refresh counts after install, confirmation, activation and removal. Reject late results for a changed base. A failed check sends no notice and cannot authorize a download. A catalog `304` still refreshes live approvals.

- Keep the installed count in the [Extensions sidebar](../../../../src/renderer/pages/extensions/ExtensionsLayout.tsx). Show a separate localized update count only when positive. All windows and plugin details use the same offers.
- Publish a `plugin-update` notice with `category: official` and `source: update`. Follow [independent delivery preferences](../../implemented/feature/2026-12-24-notification-center-os-decoupling.md). The center defaults on and OS update notifications default off. Both may be off while the sidebar still shows updates.
- Show the plugin name, installed and target versions and a short plain-text change summary. For a new offer, reuse [Discover's verified source](../../implemented/feature/2026-12-30-official-plugin-discovery.md) to read only the matching version from the bounded Chinese or English changelog. Fall back to name and versions if unavailable. Never delay the offer for release notes.
- Use a durable per-profile delivery key for the plugin and target version even with the center disabled. Coalesce concurrent attempts and suppress repeats across restarts, dismissal and catalog renewal. A later version has its own key.
- Both click paths use a typed [notification target](../../../../src/shared/data/types/notification.ts) carrying plugin ID and version. Open the installed plugin at `/app/marketplace/plugins/$pluginId` even for an OS-only alert. Show the current offer or pending state. Explain stale or unavailable targets without acting on the old version.

### Explain when the change takes effect

Show estimated timing and the verified permission diff before confirmation. Preserve denied access, require consent for additions and discard the preview if the installation or grants change. Recheck under the plugin lock before draining and committing. Evaluate the first matching row below. Give the user a reason and the next action if timing changes.

| Condition | Outcome |
| --- | --- |
| Disabled | Keep disabled. Recheck on explicit enablement. |
| No version ran in this process | Start the approved candidate after validation. No restart or live approval is required. |
| Both archives approved for `live`, all resources tracked and idle | Fence new work, drain and replace the complete generation in place. |
| Otherwise eligible, but a page or operation remains open | Keep the eligible base running. Save and close the page or finish the work, then retry without downloading again. |
| Either live approval missing, resources untracked or cleanup failed | Explain why a clean start is needed. Preserve the pending candidate for the user's next restart. Never force a restart. |

Disabling and re-enabling cannot erase execution history. Refreshing live approvals changes replacement timing without restarting the Worker. Retry re-evaluates eligibility.

## Compatibility and migration

Keep existing manifests, capability digests, catalogs and pending files. The updated host runs the declared summary in GitHub 1.1.0 and 1.1.1 without a new npm release or a Worker signature. Old `ui.worker` preferences and signed `worker` flags have no effect. New approvals describe live replacement only. Older clients that cannot read them retain their static fallback and restart path.

The new policy, scheduled notices and update count require a desktop update. Evaluate each existing archive separately before any live backfill through [maintenance](../../../../docs/dev/references/plugin/publishing.md). Git [registers providers](../../../../plugins/vcs/src/server/index.ts) the host can retain. Once Git has run, updating it still requires a restart.

## Acceptance criteria

- AC1 — A reviewed version merge automatically signs live approval only for matching archives with lifecycle evidence. A mismatched artifact fails. Replay and recovery cannot restore withdrawn approvals. (verification: release workflow and local distribution rehearsal)
- AC2 — Enabled, verified GitHub runs its declared Worker even with missing, empty or stale live approvals. Changing only live approvals preserves interaction. Disablement and revocation stop it. Invalid entries and mismatched slots cannot run. (verification: main tests and packaged Electron trial)
- AC3 — Startup, four-hour checks and overlapping manual checks share a refresh across two windows. Only installed official plugins with eligible newer versions contribute, including disabled ones. No archive is downloaded. (verification: main scheduler and installer tests)
- AC4 — All four center and OS preference combinations work. Each plugin version alerts at most once per profile across windows, dismissal and restart. The next version can alert again. Missing translations or notes preserve a useful notice. (verification: notification service and SQLite tests)
- AC5 — Installed and available counts stay distinct. Either notification opens the correct details, including OS-only delivery. Updated, pending, removed and revoked targets cannot start a stale download. (verification: renderer and Electron)
- AC6 — Two windows see one new GitHub generation after an idle switch. Open reviews and active MCP calls defer it. After work ends, retry switches versions without downloading again, losing drafts or replaying actions. (verification: packaged Electron trial)
- AC7 — A disabled plugin remains disabled. A clean first enable can apply the candidate. Running Git, missing live approval and failed cleanup show the restart reason. Re-enabling cannot bypass it. (verification: main lifecycle tests and packaged trial)
- AC8 — Network failure, stale responses, revocation and an interrupted activation neither create false notices nor activate an unverified version. Recovery preserves the committed installation and respects new permission decisions. (verification: main fault injection and restart trial)
- AC9 — Discover, install, update and settings omit `ui.worker`. An update adding only a Worker needs no extra access confirmation. Adding a host operation still requires consent. Neither legacy denials nor IPC can toggle a Worker. (verification: permission diff, IPC and renderer tests)

## Risks

An older profile may have disabled interaction. Explain that updating Cherry Studio makes interaction follow plugin enablement and that disabling the plugin stops it. A release test can miss a resource retained outside the registry. Keep the runtime veto and independent withdrawal. A background check can expose a stale action when another window updates first. Recheck on open and confirmation. An OS alert can expose plugin names on a lock screen. Retain the existing opt-in and exclude workspace and account details.
