# Agent Note: Fill-in path for DXT `user_config` placeholders

Status: proposed

English | [中文](2026-12-14-dxt-user-config-fill.zh.md)

## Problem

`.dxt` / `.mcpb` manifests declare a `user_config` section (fields such as `apiKey`, `token`, `apiSecret`, each with `type`, `title`, `description`, `required`, `sensitive`, `default`), and the server block carries `${user_config.*}` placeholders in `args`, `env`, and `headers`. The install flow is expected to collect those values and substitute them before the server runs.

Since [#27289](https://github.com/CherryHQ/cherry-studio/pull/27289) (plugin migration, verified on main `1fa4611dbb` by [#27591](https://github.com/CherryHQ/cherry-studio/issues/27591)), installs route through `PluginManagerService` and the new package layer:

1. `stripUnsubstitutedUserConfigArgs` in `parser.ts` silently deletes inline `--flag=${user_config.x}` args, so the server never learns the parameter exists, while standalone `${user_config.apiKey}` args and `API_SECRET=${user_config.apiSecret}` env values are written **verbatim** into the projected `mcp_server` row.
2. `parseDxtOrMcpbPackage` drops `manifest.user_config` entirely: the declarations never reach `ParsedPluginMcpServer`, the projection, or the UI.
3. The migration's ownership guardrails lock package-managed connection fields (command/args/env) in MCP Settings, so the user cannot repair the values either. A server with required placeholders starts with literal placeholder credentials, fails, and the only remedy is uninstalling the plugin.

Before the migration the projected server was an ordinary editable row, so the same placeholders were at least repairable in Settings. The migration note already lists interactive `${user_config.*}` prompting at install as a deferred follow-up, and it rejected in-place editing of plugin-owned rows; the fill-in path therefore has to be a controlled exception, not a general unlock.

## Proposal

Keep the declared shape, store values separately, and resolve at launch:

1. **Retain declarations and placeholders in parsing.** Parse `manifest.user_config` into `ParsedPluginMcpServer.userConfigFields` (key, type, title, description, required, sensitive, default). Remove `stripUnsubstitutedUserConfigArgs`: `${user_config.*}` placeholders stay intact in projected `args`/`env`/`headers`, so no parameter silently disappears and a placeholder is never mistaken for a substituted value.
2. **Store filled values in one new column.** Add `userConfig` (JSON object, key -> value) to `mcp_server` with a SQLite migration, drizzle schema, and DataApi schema updates. Projection never reads or overwrites this column, so plugin upgrades re-projecting `args`/`env` cannot clobber filled values, and plugin-owned servers stay excluded from JSON export as today.
3. **Resolve placeholders at launch, never into the stored row.** Extend MCP launch resolution (stdio `command`/`args`/`env`, SSE/streamableHttp `baseUrl`/`headers`) to substitute `${user_config.*}` from the row's `userConfig` via the shared `performVariableSubstitution` helper in `src/main/utils/mcpPackageManifest.ts`, the same substrate the legacy `getResolvedMcpConfig(dxtPath, userConfig)` path already uses. Secrets live only in the dedicated column, never in projected `args`/`env`.
4. **Block activation on unfilled required fields.** A server whose declared required keys lack values cannot be toggled active; the toggle reports a localized missing-configuration state naming the keys. Placeholder literals therefore never reach a running server.
5. **Editable Configuration section under the lock.** A plugin-owned server's settings page keeps command/args/env locked but renders a Configuration section with one field per declared key (masked when `sensitive`, prefilled from `default`), persisting only the `userConfig` map. This is the single controlled exception to the ownership lock; runtime fields stay editable as today.
6. **Install-time prompting stays a follow-up.** The migration deferred interactive prompting at install; this Spec's Settings path already makes every install repairable without uninstall, and a prompt layer can stack on top later.

## Alternatives considered

- **Strip every placeholder (extend the current strip to standalone args and env).** Rejected: the issue already flags the silent removal of `--token=${user_config.token}`; stripping more widens the information loss and leaves nothing to fill in.
- **Keep writing literals and let the server fail.** Rejected: that is the reported bug.
- **Allow in-place editing of projected command/args/env.** Rejected by the migration: independent edits drift against `plugin_installation` and are overwritten by upgrades. This Spec edits only the value map, which projection never touches.
- **Substitute into the stored row at projection time.** Rejected: secrets would be copied into `args`/`env`, and every value edit would need a re-projection; launch-time resolution matches the legacy `getResolvedMcpConfig` precedent and keeps one secret store.
- **Install-time interactive prompt as the only fill-in path.** Deferred: the migration scoped it out, it cannot repair already-installed plugins, and the Settings section is required either way for editing values later.

## Acceptance criteria

- AC1 — Installing a `.dxt` declaring `user_config` keeps `${user_config.*}` placeholders intact in the projected row, records the field declarations on the parsed server, and drops no arg/env/header entry (verification: unit, `parser.test.ts`, `PluginManagerService.test.ts`)
- AC2 — `mcp_server` gains `userConfig` through a migration with drizzle and DataApi schema round-trips; plugin upgrade re-projection preserves filled values (verification: unit, `db:migrations:check`, `McpServerService` tests)
- AC3 — Launch resolution substitutes placeholders in `args`, `env`, and `headers` from `userConfig`; a server with unfilled required keys cannot be activated and surfaces the localized missing-keys state (verification: unit, launch/`McpRuntimeService` tests)
- AC4 — A plugin-owned server's settings page renders the Configuration section (sensitive fields masked, defaults prefilled) editable while command/args/env stay locked, and saving persists only `userConfig` (verification: renderer, `McpSettings` tests)
- AC5 — The #27591 scenario: installing the apiKey/token/apiSecret DXT, filling the values in Settings, and launching runs the server with substituted values; on the base build the same install leaves literal placeholders and a silently removed `--token` arg (verification: unit + Electron, base/head)
- AC6 — New UI strings ship in all 18 locales, and the Spec note, its Chinese pair, and the pairing record pass the docs gates (verification: `i18n:check`, docs gate)

## Risks

- **Secret storage.** `userConfig` holds secrets in the local DB, as `env` already does for user-owned servers; plugin-owned servers remain excluded from JSON export, so filled values do not leak into exports.
- **Placeholder visibility.** Projected rows show raw `${user_config.*}` strings in the locked fields. Accepted: they document exactly what the server needs, and the Configuration section sits next to them; unfilled required keys cannot reach a running server (AC3).
- **Non-stdio transports.** Header/baseUrl placeholders on SSE and streamableHttp servers resolve through the same helper; AC3 covers them.
- **Scope creep into install-time prompting.** This Spec covers retention, storage, launch resolution, activation guard, and the Settings section. Interactive prompting at install and legacy `dxtPath` rows are out of scope and can follow as their own notes.
