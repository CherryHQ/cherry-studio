# Agent Note: Plugin skill enable preference survives parent plugin toggles

Status: implemented

English | [中文](2026-12-14-plugin-skill-enable-preference.zh.md)

## Problem

`agent_global_skill.is_enabled` was the only storage for two different facts: the user's own per-skill toggle and the parent plugin's enablement. Every plugin projection path wrote that column:

- `SkillService.setPluginSkillsEnabled` called `updateGlobalEnabled(…, enabled)` for every skill owned by the plugin, so disabling a plugin wrote `false` into all of its skills and re-enabling wrote `true` into all of them. A skill the user had disabled individually was silently re-enabled, which is the reported regression.
- `preparePluginSkillsSync` wrote `isEnabled: enabled` on both its update and insert branches, so re-installing or upgrading a plugin flattened the same preference.
- `rollbackStaged` wrote `isEnabled: previous.isGlobalEnabled` back, so a failed upgrade could persist an effective value into the raw column.

No read path consulted the plugin's own state either: `list({ agentId })` filtered only on the raw column, so a disabled plugin's skills were excluded purely because the cascade had already flattened them.

Because the column carried both meanings, the value could not distinguish "the user turned this off" from "the plugin turned this off", and there was no way to restore the user's intent after the plugin came back.

## Decision

`agent_global_skill.is_enabled` stores only the user's own preference; effective enablement is derived at read time.

`AgentGlobalSkillService.selectWithComponent` left-joins `plugin_installation` through `plugin_component.pluginId`, falling back to `agent_global_skill.source_plugin_id` via `coalesce`, and `rowToInstalledSkill` returns `row.is_enabled AND (installation == null OR installation.install_state = 'installed-enabled')`. A skill with no installation row — builtin, local, legacy marketplace — is ungated, and a `null` join result means exactly that. `list({ agentId })` applies the same availability check in SQL before mapping rows, so a disabled plugin's skills are never exposed to agents, prompt preview, the agent-config tool catalogue, or skill sessions. Any install state other than `installed-enabled` counts as disabled, which keeps the fail-closed behaviour the cascade used to provide.

Without an agent ID, `list()` keeps disabled skills visible in Settings. `SkillService.toggle` saves the requested agent preference and returns the effective state. On installation or reinstall, `install_skill` reports enablement only when both `isGlobalEnabled` and `isEnabled` are true. It explains when Settings disables the skill or its parent. In other cases where it cannot confirm enablement, it returns a warning.

No projection path writes the column any more: `setPluginSkillsEnabled` only publishes the same data-change effects `updateGlobalEnabled` emits (projection, agent membership, `/skills/:skillId`), and both `preparePluginSkillsSync` branches plus `rollbackStaged` drop their `isEnabled` writes so inserts fall back to the `true` default and updates leave the user's value intact. The notification is published from inside the data service because the `dataApiDataChange` governance fence only allows effects there, and `PluginManagerService.setEnabled` still writes `install_state` before calling the projector, so a renderer refetch triggered by the notification already sees the new effective value.

## Alternatives considered

- Remembering which skills were `false` before the parent was disabled needs new persisted state: in-memory is lost on the disable → quit → re-enable path, `plugin_kv` is purged by `clearData`, and a new column costs a migration. Strictly more machinery than joining state that already exists.
- Gating only `list({ agentId })` and leaving the raw column alone is fewer lines but fails the acceptance reading (never-touched skills must report disabled while the parent is disabled) and leaves three agent-facing readers outside that query: prompt preview, the agent-config tool catalogue, and `createBuiltinSkillSession`.
- A backfill for rows already flattened by the shipped bug cannot distinguish them from genuine user disables, so it is deliberately omitted: re-enabling one skill is a single click.

## Consequences

Skills belonging to a disabled plugin report `isGlobalEnabled: false` and disappear from every agent-facing list without their stored preference being modified, so re-enabling restores exactly the state the user left. Two behaviours follow intentionally: toggling a skill while its parent plugin is disabled persists the preference while the switch reflects the effective state, and launching such a skill now fails at session creation instead of silently re-enabling it. Fresh installs are unchanged because a newly installed plugin is enabled, so the mapper returns the row value. The MCP projection is untouched; the analogous upgrade reset for MCP servers is tracked separately.

## Verification

- Regression — `src/main/features/plugins/__tests__/PluginManagerService.test.ts` adds a seven-step case that asserts the raw column, the projected value, and `list({ agentId })` at every step: fresh install, individual disable, parent disable, parent re-enable, toggles made while the parent is disabled, and an upgrade performed while the parent is disabled. Restoring the pre-fix `is_enabled` write in the projection path makes it fail at the raw-column assertion for the untouched skill; restoring the fix makes it pass.
- Regression — `SkillService.test.ts` now pins `toggle` on both an individually disabled skill and a parent-disabled skill (the agent preference is still written, the returned state is `false`) and asserts the agent-scoped query materialises a single SQL row when a disabled plugin's child is stored enabled; `skills.test.ts` covers all four `toggle` results, including `{ isGlobalEnabled: true, isEnabled: false }`; `PluginSkillDistribution.test.ts` reinstalls a remote skill through `install_skill` in three SQLite-backed scenarios (fresh, individually disabled, parent disabled). `PluginSkillRemoteUpdate.test.ts` and `createBuiltinSkillSession.test.ts` pass unchanged. Six files, 182 tests.
- Fault evidence (enablement reporting and SQL filtering) — five faults were injected and reverted: the requested-only `toggle` result, an agent-only tool check, a global-only tool check, the JavaScript availability filter replacing the SQL predicate, and the pre-fix projection write. Each failed the assertion it targets (2, 2, 1, 1 and 1 failing tests respectively); the restored tree runs 182 of 182. None were committed.
- Fault evidence (round 1, preference preservation) — the temporary fault was applied with `git stash` on `SkillService.ts` only, never committed; the run failed with `expected false to be true` at the assertion that the untouched skill's raw value is unchanged after the parent is disabled.
