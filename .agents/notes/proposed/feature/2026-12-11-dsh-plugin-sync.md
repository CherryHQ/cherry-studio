# Agent Note: Sync DeepSeek Harness plugins into the Code Mate profile

Status: proposed

English | [中文](2026-12-11-dsh-plugin-sync.zh.md)

## Problem

DeepSeek Harness (DSH) installs plugins per profile: `dsh plugin --profile <name> add` records the package in `$DSH_HOME/profiles/<name>/package.json` and its `dsh.profile.bundles` list, and only that profile loads it. The DSH Web and Desktop plugin panels install into the `web` and `desktop` profiles. Code Mate launches `dsh --profile acp` by default and never reads or changes another profile's plugins, so a plugin the user already installed, such as `@nanmicoder/dsh-agent-teams`, is silently missing from Code Mate sessions.

Reproduced with DSH 0.2.2-rc.5 and `@nanmicoder/dsh-agent-teams@0.1.33`, booting `--profile acp` over ACP as Code Mate does: with the plugin only in `web`, the model request carries 23 tools and no `agent_teams_*`; after `dsh plugin --profile acp add` it carries 37 tools including all 14 `agent_teams_*` tools.

## Proposal

- `DeepSeekHarnessService` gains a read-only plugin inventory for the managed DSH home (`external.deepseek_harness.config`). It reads `profiles/*/package.json` without starting DSH. Only dependencies that DSH activated as bundles (`dsh.profile.bundles`) count as plugins. Active `acp` bundles are reported as installed. An active bundle of another profile is available when `acp` does not declare that dependency name at all, so a declared but inactive `acp` package is never replaced. Each entry carries its source profile and a display spec without URL user information.
- A sync operation installs selected available plugins into `acp` by running the resolved DSH executable as `dsh plugin --profile acp add --save-exact <spec>`, one plugin at a time, with the managed `DSH_HOME` and the credential-stripped environment the runtime already uses. Main re-reads the inventory and accepts only package names it finds available; the renderer never supplies a spec. The install spec follows DSH's own rule for re-adding a recorded dependency: a relative `file:` or `link:` spec is resolved against its source profile, URL user information is dropped so credentials never reach the renderer or the child arguments, and a dependency key that differs from the installed package name is kept as an alias. Each result reports success or DSH's error output. An install that exceeds its time limit stops the whole DSH process tree, including pnpm, before the next sync may start.
- Two IpcApi routes expose the inventory and the sync operation.
- The DeepSeek Harness page under Agent services gains a Plugins dialog: installed plugins, available plugins with their source profile, a sync action per plugin and for all, the error for a failed plugin, and a note that open sessions pick up synced plugins only after they restart.
- Out of scope, still tracked in #22966: removal, enable/disable, updates, marketplace or arbitrary-spec installs, and automatic syncing.

## Alternatives considered

- Sync automatically before every launch: rejected because it loads third-party code into Code Mate without a user action, writes the user's DSH home on every session start, and adds network installs to launch latency.
- Launch Code Mate with the user's `web` or `desktop` profile: rejected because those profiles boot the Web or Desktop application, not the ACP server that Code Mate needs.
- Insert the plugin through the home-level `cordis.patch.yml`: rejected because DSH resolves bundle packages only from its installation and the profile's own `node_modules`.
- Copy or symlink another profile's `node_modules`: rejected because it bypasses the compatibility checks and bundle reconciliation that `dsh plugin` performs.
- A complete plugin manager as requested in #22966: deferred; this change closes the reported gap and leaves that scope decision open.

## Acceptance criteria

- AC1 — With a plugin installed in `web` or `desktop` but not in `acp`, the Plugins dialog lists it as available with its source profile, and plugins in `acp` are listed as installed. (verification: unit + renderer)
- AC2 — Syncing an available plugin adds it under the same dependency key to `profiles/acp/package.json` through `dsh plugin --profile acp add --save-exact`, and a newly started Code Mate DSH session that uses the default `--profile acp` arguments in the managed DSH home exposes the plugin's tools to the model. (verification: unit + Electron)
- AC3 — The sync route rejects a package name that is not available from another profile, has no input for a spec, and never sends URL user information to the renderer or the DSH child arguments. (verification: unit)
- AC4 — A failed install shows DSH's error for that plugin and does not stop or undo the other selected plugins. (verification: unit + renderer)
- AC5 — All new user-visible strings exist in every locale and the i18n gate passes. (verification: docs gate)
- AC6 — A timed-out install terminates DSH and its pnpm child before the sync operation returns, so a retry cannot overlap it. (verification: unit)

## Risks

- A synced plugin runs inside Code Mate's DSH process with the session's permissions. The explicit action and the restriction to plugins the user already installed in DSH bound this.
- Plugins whose value is Web-only UI install but show nothing in Code Mate. DSH's ACP server exposes no slash commands, so such plugins need natural-language triggers.
- Installing needs network access and `pnpm` on `PATH`; DSH reports a missing `pnpm` and incompatible versions, and the panel shows that message. A source that needs credentials embedded in its URL fails unless the installer authenticates it some other way, which matches what DSH does when it re-adds such a dependency.
- Synced versions do not follow later upgrades in the source profile; a newer version there is not offered again while `acp` already has the package.
- An agent whose environment overrides `DSH_HOME`, or whose saved arguments select a different profile, reads a home or profile that this panel does not manage.
