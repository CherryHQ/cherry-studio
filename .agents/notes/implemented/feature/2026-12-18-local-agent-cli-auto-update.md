# Agent Note: Automatic updates for enabled local agent CLIs

Status: implemented

English | [中文](2026-12-18-local-agent-cli-auto-update.zh.md)

## Problem

Agent Services previously checked for newer CLI versions only when a user opened an agent's details page and required clicking the manual update button each time. Enabled CLIs therefore drifted behind upstream releases until the user remembered to revisit Settings.

## Decision

The global preference `feature.code_cli.auto_update` defaults to `true` and is exposed as a checkbox at the bottom of the Agent Services sidebar (`LocalAgentDirectory`).

`LocalAgentInstallService` owns automatic updates in the main process:

- After startup (`onAllReady`, and on `onReady` across `restart()`), it subscribes to `PreferenceService` changes and schedules a background `SingleFlight` check via `SchedulerService` (30 s initial delay, then every 4 hours with ±15% jitter). Toggling the preference disposes the registered schedule handle when disabled and triggers an immediate check (with a trailing rerun if a scan is already in flight) when re-enabled.
- `ai.local_agents.version` (`getVersion`) remains read-only by default. Only the Agent Services details view opts in via `autoUpgrade: true`; enabling, creating, or restoring a local agent (`onLocalAgentEnabled`) also checks and triggers an auto-upgrade when eligible, while chat error banners (`AgentErrorUpgrade`) stay read-only and mirror shared upgrade state.
- Auto-updates apply only to enabled local agents without `executableOverride` whose detected installation supports in-app upgrades (`canUpgrade`). Disabled CLIs still show the manual update prompt.
- Before starting an auto-upgrade, `maybeAutoUpgrade` re-verifies the installed version so delayed lookups never reinstall or downgrade a CLI that another pass already upgraded. After an upgrade exits cleanly, it re-inspects the installed version and records `(presetId, targetVersion)` as failed if the binary did not advance to `targetVersion`, preventing infinite retry loops when upstream channels lag or `PATH` entries shadow the upgraded binary.
- Active usage is never interrupted: if a managed CLI Gateway/WebUI host is running or starting (`isAgentHostRunning`) or any tracked in-memory session for the preset is busy under `{ scope: 'idle' }` or `{ scope: 'archive' }`, the upgrade is deferred (including right before closing idle warm sessions) and retried on a later check without marking the version as failed. Genuine install failures are deduplicated per `(presetId, targetVersion)` via `busyInstallResults` tracking until the next scheduled cycle, a manual upgrade click, or toggling the preference back on.
- Active install and upgrade operations are normalized to canonical `LocalAgentPreset['id']` keys and published to the `feature.local_agent.installing` shared cache so Agent Services (excluding `cursor` and `executableOverride` agents) and chat upgrade banners reflect background upgrades in real time without trapping the Advanced Settings drawer.

## Alternatives considered

- Adding a per-CLI checkbox on each details header or inside advanced settings was rejected because users generally want a single default-on policy across all enabled CLIs without configuring each agent individually.
- Upgrading all detected CLIs regardless of enabled state was rejected to avoid modifying third-party binaries the user has not enabled in Cherry Studio.
- Triggering auto-upgrades from the renderer only was rejected because multiple windows would race and background updates would not run unless the user opened Settings.

## Consequences

Enabled CLIs stay current automatically with zero manual clicks, while users who pin versions can uncheck a single global box or configure `executableOverride`. Background upgrades reuse the same package-manager ownership checks and idle-session guards as manual upgrades and stay quiet on completion by broadcasting `binary.availability_changed`.

## Verification

- AC1 — `src/renderer/pages/localAgents/components/__tests__/LocalAgentDirectory.test.tsx`: verifies `feature.code_cli.auto_update` defaults to checked, persists toggles, and reflects shared `feature.local_agent.installing` progress.
- AC2 — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts`: verifies enabled CLIs auto-upgrade on version lookup while disabled, `executableOverride`, and opted-out CLIs are skipped.
- AC3 — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts`: verifies busy sessions defer auto-upgrade without interruption and succeed once idle, failing versions deduplicate within a cycle before retrying on the next scheduled pass, and a stale scheduled lookup skips reinstalling after another upgrade already installed the target version.
- AC4 — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts` and `src/main/ipc/handlers/__tests__/ai.test.ts`: verifies startup periodic scheduling, preference change reactions, and enable-time hooks, including the production installer notifications from `ai.local_agents.update_settings`, `ai.agent.create`, and `ai.agent.restore`.
