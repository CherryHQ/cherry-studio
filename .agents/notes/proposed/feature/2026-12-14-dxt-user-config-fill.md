# Agent Note: Fill-in path for DXT `user_config` placeholders

Status: proposed

English | [中文](2026-12-14-dxt-user-config-fill.zh.md)

## Problem

`.dxt` / `.mcpb` manifests declare a `user_config` section (fields such as `apiKey`, `token`, `apiSecret`, each with `type`, `title`, `description`, `required`, `sensitive`, `default`), and the server block carries `${user_config.*}` placeholders in `args` and `env`. The install flow is expected to collect those values and substitute them before the server runs.

Since [#27289](https://github.com/CherryHQ/cherry-studio/pull/27289) (plugin migration, verified on main `1fa4611dbb` by [#27591](https://github.com/CherryHQ/cherry-studio/issues/27591)), installs route through `PluginManagerService` and the new package layer:

1. `stripUnsubstitutedUserConfigArgs` in `parser.ts` silently deletes inline `--flag=${user_config.x}` args, so the server never learns the parameter exists, while standalone `${user_config.apiKey}` args and `API_SECRET=${user_config.apiSecret}` env values are written **verbatim** into the projected `mcp_server` row.
2. `parseDxtOrMcpbPackage` drops `manifest.user_config` entirely: the declarations never reach `ParsedPluginMcpServer`, the projection, or the UI.
3. The migration's ownership guardrails lock package-managed connection fields (command/args/env) in MCP Settings, so the user cannot repair the values either. A server with required placeholders starts with literal placeholder credentials, fails, and the only remedy is uninstalling the plugin.

Damage already shipped: installations made with the current parser have lost their inline argument templates (the stripped `--token=${user_config.token}` cannot be reconstructed from the projected row) and carry no declarations. `PluginManagerService` reparses catalog metadata without restoring the projected row, so a fill-in feature alone cannot repair them; the repair path must come from the on-disk package.

Before the migration the projected server was an ordinary editable row, so the same placeholders were at least repairable in Settings. The migration note already lists interactive `${user_config.*}` prompting at install as a deferred follow-up, and it rejected in-place editing of plugin-owned rows; the fill-in path therefore has to be a controlled exception, not a general unlock.

## Proposal

Keep the declared shape, store values separately, resolve at launch, and repair existing installs from disk:

1. **Retain declarations and placeholders in parsing.** Parse `manifest.user_config` into `ParsedPluginMcpServer.userConfigFields` (key, type, title, description, required, sensitive, default). Remove `stripUnsubstitutedUserConfigArgs`: `${user_config.*}` placeholders stay intact in projected `args`/`env`, so no parameter silently disappears and a placeholder is never mistaken for a substituted value.
2. **Store filled values in one new column, declarations in another.** Add `userConfig` (JSON object, key -> value) and `userConfigFields` (JSON array of declarations, so the Settings page can render fields without reparsing the package) to `mcp_server` with a SQLite migration, drizzle schema, and DataApi schema updates. The two columns have different owners: `userConfigFields` is package-derived, so projection owns it and refreshes it on install, upgrade, and repair; `userConfig` is user data, so projection never reads or overwrites it. When a plugin upgrade adds or removes declarations, the refreshed `userConfigFields` reflects the new manifest while filled `userConfig` values survive keyed by field name; values for removed declarations are kept in the map but no longer rendered. Plugin-owned servers stay excluded from JSON export as today.
3. **Repair existing installations from the on-disk package.** On app upgrade (and whenever a plugin-owned server's package directory is still present under `Data/PluginsPackages/<pluginId>`), re-parse the installed manifest and re-project the row's `args`/`env` templates and `userConfigFields` declarations, restoring inline arguments the old parser stripped. Filled `userConfig` values are preserved keyed by field name; declarations that no longer exist in the manifest keep their stored values but stop rendering. No reinstall is needed.
4. **Resolve placeholders at launch, never into the stored row.** Extend stdio launch resolution (`command`/`args`/`env`) to substitute `${user_config.*}` via a typed resolver built on the shared placeholder helpers in `src/main/utils/mcpPackageManifest.ts`. Resolution order per key: filled `userConfig` value, then the declared `default`, then unset. Typed scalar values (`boolean`, `number`) convert with `String(value)`, so `false` and `0` are real values, not misses. Unset handling: a whole-entry placeholder (an arg equal to `${user_config.x}` or `--flag=${user_config.x}`, or an env value equal to `${user_config.x}`) with an unset optional key is omitted from the launch config; when the omitted arg is the separate operand of a preceding option (`["--database", "${user_config.database_path}"]`), the option is omitted with it, so argument grouping stays valid. An unset required key blocks activation (below). Any placeholder still unresolved after this pass, including one embedded in a larger string such as `Bearer ${user_config.token}`, blocks activation regardless of optionality, so no literal ever reaches the transport.
5. **Block activation on unfilled required or unresolved fields.** A server whose required keys lack values, or whose launch config would still contain a `${user_config.*}` literal after resolution, cannot be toggled active; the toggle reports a localized missing-configuration state naming the keys.
6. **Editable Configuration section under the lock.** A plugin-owned server's settings page keeps command/args/env locked but renders a Configuration section with one field per declared key (masked when `sensitive`, prefilled from `default`), persisting only the `userConfig` map. This is the single controlled exception to the ownership lock; runtime fields stay editable as today.
7. **Install-time prompting stays a follow-up.** The migration deferred interactive prompting at install; this Spec's Settings path already makes every install repairable without uninstall, and a prompt layer can stack on top later.

Scope: the DXT/MCPB parser emits only stdio servers today, so this Spec covers stdio packages. Remote (SSE/streamableHttp) package servers are unchanged: their parser URL-normalizes `baseUrl`, which percent-encodes `${...}` templates, and this Spec makes no substitution claim there; remote declaration handling is left to a future note.

## Alternatives considered

- **Strip every placeholder (extend the current strip to standalone args and env).** Rejected: the issue already flags the silent removal of `--token=${user_config.token}`; stripping more widens the information loss and leaves nothing to fill in.
- **Keep writing literals and let the server fail.** Rejected: that is the reported bug.
- **Allow in-place editing of projected command/args/env.** Rejected by the migration: independent edits drift against `plugin_installation` and are overwritten by upgrades. This Spec edits only the value map, which projection never touches.
- **Substitute into the stored row at projection time.** Rejected: secrets would be copied into `args`/`env`, and every value edit would need a re-projection; launch-time resolution matches the legacy `getResolvedMcpConfig` precedent and keeps one secret store.
- **Repair by database rewrite at startup without reparsing.** Rejected: stripped inline arguments exist only in the on-disk manifest, not in any row, so only a re-parse can restore them.
- **Install-time interactive prompt as the only fill-in path.** Deferred: the migration scoped it out, it cannot repair already-installed plugins, and the Settings section is required either way for editing values later.

## Acceptance criteria

- AC1 — Installing a `.dxt` declaring `user_config` keeps `${user_config.*}` placeholders intact in the projected row, records the field declarations on the parsed server and in `userConfigFields`, and drops no arg/env entry (verification: unit, `parser.test.ts`, `PluginManagerService.test.ts`)
- AC2 — `mcp_server` gains `userConfig` and `userConfigFields` through a migration with drizzle and DataApi schema round-trips; projection owns `userConfigFields` on install, upgrade, and repair while never overwriting `userConfig`; a plugin upgrade adding a declaration makes it renderable in Settings, and one removing a declaration stops rendering it, both preserving filled values keyed by field name (verification: unit, `db:migrations:check`, `McpServerService` tests)
- AC3 — Launch resolution on stdio servers substitutes placeholders in `command`/`args`/`env` from `userConfig`, applying declared defaults and `String()` conversion for `boolean`/`number` values; an unset optional whole-entry placeholder is omitted; an unset required key or any unresolved embedded placeholder blocks activation with the localized missing-keys state; in every case no `${user_config.` literal reaches the transport, and the separate-operand case resolves `["--database", "${user_config.database_path}", "--timeout", "30"]` with the key unset to exactly `["--timeout", "30"]` (verification: unit, launch/`McpRuntimeService` tests covering required-filled, optional-unset, required-unset, embedded-unresolved, `false`, `0`, and option-operand grouping)
- AC4 — A plugin-owned server's settings page renders the Configuration section (sensitive fields masked, defaults prefilled) editable while command/args/env stay locked, and saving persists only `userConfig` (verification: renderer, `McpSettings` tests)
- AC5 — The #27591 scenario: installing the apiKey/token/apiSecret DXT, filling the values in Settings, and launching runs the server with substituted values; on the base build the same install leaves literal placeholders and a silently removed `--token` arg (verification: unit + Electron, base/head)
- AC6 — New UI strings ship in all 18 locales, and the Spec note, its Chinese pair, and the pairing record pass the docs gates (verification: `i18n:check`, docs gate)
- AC7 — Upgrade repair: a database whose plugin was installed with the current (stripping) parser gets its projected row re-parsed from the on-disk package on app upgrade, restoring the stripped `--token=${user_config.token}` argument template and the declarations without touching filled values; the user then fills the values in Settings and launches successfully without reinstalling the package (verification: unit, `PluginManagerService` repair tests)

## Risks

- **Secret storage.** `userConfig` holds secrets in the local DB, as `env` already does for user-owned servers; plugin-owned servers remain excluded from JSON export, so filled values do not leak into exports.
- **Placeholder visibility.** Projected rows show raw `${user_config.*}` strings in the locked fields. Accepted: they document exactly what the server needs, and the Configuration section sits next to them; unresolved placeholders cannot reach a running server (AC3).
- **Repair re-parse drift.** The upgrade re-parse trusts the on-disk package, which is the same source the original projection used; if the directory is missing, the row is left as-is and the server simply stays in its current (broken-but-inert) state until reinstall.
- **Scope creep into install-time prompting or remote packages.** This Spec covers stdio retention, storage, repair, launch resolution, activation guard, and the Settings section. Interactive prompting at install, remote-package placeholder handling, and legacy `dxtPath` rows are out of scope and can follow as their own notes.
