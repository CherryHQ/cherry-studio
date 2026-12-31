# Agent Note: Auto-download official successors for enabled v2.2.12 built-in plugins

Status: implemented

English | [中文](2026-12-31-retired-builtin-official-migration.zh.md)

This decision partially updates the explicit-install-only rule in [host extensions](2026-12-28-plugin-host-extensions.md) and [official Git](2026-12-28-git-official-package.md). Fresh installs and profiles that kept `builtin.vcs` or `builtin.github` disabled still require explicit installation from Discover. Existing path mappings, [Migration 0068](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql), signature verification and non-migration of legacy KV and UI preferences remain unchanged.

## Problem

In `v2.2.12`, Git (`builtin.vcs`) and GitHub (`builtin.github`) shipped as built-in plugins, disabled by default. Users who explicitly enabled them in `v2.2.12` lost both features after upgrading to the standalone official packages (`cherry.git` and `cherry.github`) until they discovered and manually reinstalled each plugin from Discover.

## Current behavior and evidence

In `v2.2.12`, [Migration 0065](../../../../migrations/sqlite-drizzle/0065_plugin_ownership.sql) persisted built-in enablement in the `plugin` table with `source = 'builtin'`. Enabling Git or GitHub updated `plugin.enabled` to `1` for `builtin.vcs` or `builtin.github`. Subsequent releases removed both static registrations from [registerBuiltinPlugins.ts](../../../../src/main/services/plugins/registerBuiltinPlugins.ts) without deleting those `plugin` rows. [PluginManagerService](../../../../src/main/features/plugins/PluginManagerService.ts) only recovered already-installed official rows on startup.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Retired built-in record | A `plugin` row with `id` in `('builtin.vcs', 'builtin.github')` and `source = 'builtin'`. `enabled = 1` represents an unsettled v2.2.12 opt-in; `enabled = 0` represents never enabled, previously disabled, or settled migration. The row stays in SQLite so legacy storage and worktree ownership checks remain intact. |
| Official successor | The signed official package (`cherry.git` or `cherry.github`) resolved from the pinned official catalog for the current desktop, SDK, platform and channel. |
| Settled migration | Atomic transition in SQLite that records the installed official successor and clears `enabled = 0` on its retired built-in row. |

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| [PluginService](../../../../src/main/data/services/PluginService.ts) | Pure SQLite queries (`exists`, `isBuiltinEnabledTx`) and atomic settlement (`disableExistingBuiltinTx`) on `plugin`. |
| [legacyBuiltins.ts](../../../../src/main/features/plugins/package/official/legacyBuiltins.ts) | Maps retired built-ins (`builtin.vcs` → `cherry.git`, `builtin.github` → `cherry.github`) and selects the highest compatible unrevoked release. |
| [OfficialInstaller](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts) | Persists and re-verifies downloaded bytes against the signed catalog, atomically commits the installation and settles the retired built-in row on both automatic migration and manual fresh installs. |
| [PluginManagerService](../../../../src/main/features/plugins/PluginManagerService.ts) | Runs non-blocking background migration during `onAllReady`, serializes per-plugin mutations, activates each migrated package via [OfficialActivation](../../../../src/main/features/plugins/package/official/OfficialActivation.ts), broadcasts `plugin.state_changed`, and aborts cleanly on `onStop`. |

## Invariants

1. Profiles without `source = 'builtin'` and `enabled = 1` for `builtin.vcs` or `builtin.github` trigger zero unsolicited catalog or package network requests on startup.
2. Every migrated package passes the full pinned Ed25519 catalog, compatibility, revocation, length, SHA-512 integrity, manifest and capability digest verification before writing or executing code.
3. Settling a retired built-in row (`enabled = 0`) is atomic with committing the official installation (both automatic migration and manual install) and never deletes the `plugin` row, so legacy storage and worktree ownership checks stay intact and uninstalling the official successor never triggers re-installation.
4. Existing official installations (including disabled ones) and conflicting non-official occupants at the target ID are never overwritten or force-enabled.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Ready[onAllReady background check] --> Pending{Enabled retired built-in without existing target?}
  Pending -->|No| Idle[No network request]
  Pending -->|Official already installed| Settle[Set legacy built-in enabled=0]
  Pending -->|Yes| Refresh[Refresh signed official catalog]
  Refresh -->|Offline or invalid| Retry[Keep legacy enabled=1 for next launch]
  Refresh -->|Compatible release| Download[Download and verify archive]
  Download -->|Failed or aborted| Retry
  Download -->|Verified| Lock[Acquire per-plugin lock and recheck occupancy]
  Lock -->|Commit tx| Install[Install official row and set legacy enabled=0]
  Install --> Activate[OfficialActivation.enable]
  Activate -->|Active| Broadcast[Broadcast plugin.state_changed]
  Activate -->|Setup failed| Disabled[Keep installed-disabled and broadcast state]
```

Each pending plugin runs independently so one download or verification failure does not block the other. `onStop` closes the official client signal and awaits the background task before draining active plugins.

## Falsifiable assumptions and revisit conditions

This migration assumes `v2.2.12` users opted into Git or GitHub explicitly because both defaulted to `enabled = 0`. Once upgrades from `v2.2.12` are no longer supported, the `legacyBuiltins.ts` hook can be removed without affecting installed official packages.

## Alternatives considered

- Adding a new SQLite migration or preference flag to track migration completion duplicates state that already lives atomically on the retired `plugin` row and risks drift across crashes or manual installs.
- Installing migrated packages as disabled would leave upgraded users without Git or GitHub until they manually re-enable them, breaking continuity for a formerly built-in capability.
- Deleting the retired `builtin.*` row on settlement would cascade-delete `plugin_kv`, `plugin_entity_state` and `plugin_secret` rows and weaken non-builtin conflict checks.

## Decision

During `PluginManagerService.onAllReady`, check `plugin` rows for `builtin.vcs` and `builtin.github` with `source = 'builtin'` and `enabled = 1`. When an eligible retired built-in has no existing target plugin row, refresh the signed official catalog in the background, download and verify the latest compatible unrevoked release (`cherry.git` before `cherry.github`), atomically install the package while setting the legacy row's `enabled = 0`, and activate it through `OfficialActivation.enable`. Manual fresh installs through `OfficialInstaller.commit` also clear `enabled = 0` on the corresponding retired built-in row so installing and later uninstalling never causes a future auto-reinstall.

## Compatibility and migration

Host path mappings (`CHERRY_HOME/repos`, worktrees) and [Migration 0068](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql) remain unchanged. Legacy KV, entity state, secrets and UI preferences under `builtin.vcs` and `builtin.github` are preserved in place and are not copied across plugin owners.

## Consequences

Users upgrading from `v2.2.12` who had enabled Git or GitHub regain them automatically on their first online startup without losing the ability to disable or uninstall them permanently. Offline upgrades retry automatically on subsequent launches without blocking app readiness.

## Verification

- Regression — `pnpm test:main src/main/features/plugins/__tests__/PluginManagerService.test.ts`: verifies automatic download, signature verification, activation, `plugin.state_changed` broadcast, legacy storage retention, no re-install after uninstall, zero network fetches for disabled/non-builtin rows, offline retry, settlement across manual install and uninstall, preservation of disabled official/conflicting local rows, and per-plugin failure isolation.
