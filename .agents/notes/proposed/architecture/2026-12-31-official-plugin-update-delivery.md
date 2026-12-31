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
| Execution approval | The publisher signs separate `worker` and `live` decisions for one plugin ID, version and archive integrity value. Each signed list belongs to one catalog sequence. |
| Update offer | One profile's installed digest and highest eligible newer release. A change to either invalidates the offer. |
| Update notice | One profile, plugin ID and target version. A notice records discovery. Opening or dismissing it leaves the offer available. |
| Pending update | The candidate the user confirmed against a particular installation and access set. Its activation can outlive the window that requested it. |

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| [Release workflow](../../../../.github/workflows/plugin-release.yml) | Select reviewed archives, verify release evidence and sign independent execution decisions. Plugins cannot grant themselves either capability. |
| [Plugin manager](../../../../src/main/features/plugins/PluginManagerService.ts) | Schedule checks in main, reuse [offer selection](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts) and share one snapshot across windows. Own the decision to notify. |
| [Notification service](../../../../src/main/services/NotificationService.ts) | Apply existing center and OS preferences, persist eligible records and route clicks to the installed plugin. |
| [Activation](../../../../src/main/features/plugins/package/official/OfficialActivation.ts) and [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) | Decide when a confirmed update can run. Keep one generation serving the plugin across all windows. |

## Invariants

- Checking, notifying and opening a notice never fetch an archive, grant access, enable a plugin or confirm an update. Download and confirmation remain separate user actions.
- Worker eligibility, live replacement and user consent are independent. The host enforces effective `ui.worker` access, the signed archive decision and the [slot contract](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md). Keep static GenUI available.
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
  Start -->|Published| Active[Show new active version]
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

Requiring a separate manual renewal for every version left the published GitHub Worker inactive. Carrying grants by plugin ID would authorize different bytes. Replacing only the UI can pair new actions with an old server. Polling from each renderer would multiply requests and miss updates with all windows closed. Reusing the desktop release target would send plugin users to the application updater.

## Proposal

### Issue decisions during publication

During a routine [Changesets release](../../implemented/process/2026-12-30-official-plugin-changesets.md), derive both flags for each new archive from the reviewed merge and its verified build. Keep evidence tied to the exact source SHA and npm integrity. Run checks without publishing credentials. The protected signing job verifies that evidence against the artifact it lists.

- Grant `worker` automatically for a declared Worker covered by official release review, including network and storage use, entry validation and a working static fallback. A missing declaration or missing review leaves it off.
- Grant `live` automatically only after the packaged release passes repeated activation and disposal checks. Exercise two windows, open pages, in-flight commands and MCP calls, stale handles and cleanup of listeners and subprocesses. A synthetic version alone cannot qualify different bytes.

Missing evidence for one flag leaves that flag off. A failed required build, identity or integrity check still stops publication. Only the first listing of a new digest from the reviewed version PR can add these automatic grants. Publish `catalog.json` and `approvals.json` together using the existing signatures. Preserve eligible prior decisions and never undo a withdrawal on retry, replay or [recovery](../../implemented/bug-fix/2026-12-31-official-plugin-main-deployment.md). Reviewed `renew` can withdraw either flag independently. Revocation of the release overrides both.

### Discover once and deliver through existing channels

For each profile with official plugins, compute offers after startup recovery. Reuse the existing catalog refresh or perform one if all installed official plugins are disabled. Schedule one check every four hours through [SchedulerService](../../../../src/main/core/scheduler/SchedulerService.ts). Share concurrent automatic and manual refreshes through the [catalog client](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts). Stop scheduling on shutdown. Keep manual checks available independently of desktop upgrades.

Reconcile against current installations before publishing results. Exclude uninstalled, built-in, community, incompatible, revoked and already pending entries. Refresh counts after install, confirmation, activation and removal. Reject late results for a changed base. A failed check sends no notice and cannot authorize a download. A catalog `304` still refreshes execution approvals.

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

Disabling and re-enabling cannot erase execution history. An approval-only refresh may restore or stop a Worker in the current slot without replacing the server. Retry re-evaluates any newly available live approvals.

## Compatibility and migration

Keep the existing manifest, catalog, approval format, user grants and pending files. Hosts that already verify approvals can use new decisions on refresh. Scheduled notices and the update count require a desktop build containing this feature. [Manual maintenance](../../../../docs/dev/references/plugin/publishing.md#approve-worker-execution-and-live-updates) remains available. Evaluate already published GitHub 1.1.0 and 1.1.1 separately before any backfill through `renew`. Do not republish npm or infer approval from the newer version. Git [registers providers](../../../../plugins/vcs/src/server/index.ts) the host can retain. Once Git has run, updating it still requires a restart. Community permissions stay unchanged.

## Acceptance criteria

- AC1 — A reviewed version merge signs only the matching archives and independently proven flags without a second manual deployment. A mismatched artifact fails. Replay and recovery cannot restore withdrawn grants. (verification: release workflow and local distribution rehearsal)
- AC2 — The same GitHub archive switches between static and interactive summaries on approval changes, including a catalog `304`. A denied user grant or stale approval prevents Worker execution. (verification: packaged Electron trial)
- AC3 — Startup, four-hour checks and overlapping manual checks share a refresh across two windows. Only installed official plugins with eligible newer versions contribute, including disabled ones. No archive is downloaded. (verification: main scheduler and installer tests)
- AC4 — All four center and OS preference combinations work. Each plugin version alerts at most once per profile across windows, dismissal and restart. The next version can alert again. Missing translations or notes preserve a useful notice. (verification: notification service and SQLite tests)
- AC5 — Installed and available counts stay distinct. Either notification opens the correct details, including OS-only delivery. Updated, pending, removed and revoked targets cannot start a stale download. (verification: renderer and Electron)
- AC6 — Two windows see one new GitHub generation after an idle switch. Open reviews and active MCP calls defer it. After work ends, retry switches versions without downloading again, losing drafts or replaying actions. (verification: packaged Electron trial)
- AC7 — A disabled plugin remains disabled. A clean first enable can apply the candidate. Running Git, missing live approval and failed cleanup show the restart reason. Re-enabling cannot bypass it. (verification: main lifecycle tests and packaged trial)
- AC8 — Network failure, stale responses, revocation and an interrupted activation neither create false notices nor activate an unverified version. Recovery preserves the committed installation and respects new permission decisions. (verification: main fault injection and restart trial)

## Risks

A release test can miss a resource retained outside the registry. Keep the runtime veto and independent withdrawal. A background check can expose a stale action when another window updates first. Recheck on open and confirmation. An OS alert can expose plugin names on a lock screen. Retain the existing opt-in and exclude workspace and account details.
