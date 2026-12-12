# Agent Note: Sync DeepSeek Harness plugins into the Code Mate profile

Status: implemented

English | [中文](2026-12-11-dsh-plugin-sync.zh.md)

## Problem

DeepSeek Harness (DSH) installs plugins per profile: `dsh plugin --profile <name> add` records the package in `$DSH_HOME/profiles/<name>/package.json` and its `dsh.profile.bundles` list, and only that profile loads it. The DSH Web and Desktop plugin panels install into the `web` and `desktop` profiles. Code Mate launches `dsh --profile acp` by default and never read or changed another profile's plugins, so a plugin the user already installed, such as `@nanmicoder/dsh-agent-teams`, was silently missing from Code Mate sessions.

Reproduced with DSH 0.2.2-rc.5 and `@nanmicoder/dsh-agent-teams@0.1.33`, booting `--profile acp` over ACP as Code Mate does: with the plugin only in `web`, the model request carried 23 tools and no `agent_teams_*`; after `dsh plugin --profile acp add` it carried 37 tools including all 14 `agent_teams_*` tools.

## Decision

- `DeepSeekHarnessService.listPlugins()` reads `profiles/*/package.json` of the managed DSH home (`external.deepseek_harness.config`) without starting DSH. Only dependencies that DSH activated as bundles (`dsh.profile.bundles`) count as plugins. Active `acp` bundles are installed. An active bundle of another profile is available when `acp` does not declare that dependency name at all, so a declared but inactive `acp` package is never replaced. Desktop wins over Web, then other profiles alphabetically. Displayed specs carry no URL user information.
- `DeepSeekHarnessService.syncPlugins(names)` re-reads the profiles, accepts only names it finds available, and runs `dsh plugin --profile acp add --save-exact <spec>` one plugin at a time with the managed `DSH_HOME` and the credential-stripped environment. The spec follows DSH's own rule for re-adding a recorded dependency: local paths resolve against the source profile, URL user information is dropped, and a key that differs from the installed package name stays as an alias. Each install runs in its own process group; a five-minute timeout stops the whole tree, including pnpm, before the call returns.
- IpcApi routes `deepseek_harness.plugin.list` and `deepseek_harness.plugin.sync` expose the two operations; the renderer passes only package names.
- The DeepSeek Harness page under Agent services has a Plugins dialog with available plugins and their source profile, installed plugins, Sync and Sync all, the DSH error under a failed row, and a note that open sessions load synced plugins after they restart.
- Out of scope, still tracked in #22966: removal, enable/disable, updates, marketplace or arbitrary-spec installs, and automatic syncing.

## Alternatives considered

- Sync automatically before every launch: rejected because it loads third-party code into Code Mate without a user action, writes the user's DSH home on every session start, and adds network installs to launch latency.
- Launch Code Mate with the user's `web` or `desktop` profile: rejected because those profiles boot the Web or Desktop application, not the ACP server that Code Mate needs.
- Insert the plugin through the home-level `cordis.patch.yml`: rejected because DSH resolves bundle packages only from its installation and the profile's own `node_modules`.
- Copy or symlink another profile's `node_modules`: rejected because it bypasses the compatibility checks and bundle reconciliation that `dsh plugin` performs.
- A complete plugin manager as requested in #22966: deferred; this change closes the reported gap and leaves that scope decision open.

## Consequences

- A synced plugin runs inside Code Mate's DSH process with the session's permissions. The explicit action and the restriction to plugins the user already installed in DSH bound this.
- Plugins whose value is Web-only UI install but show nothing in Code Mate. DSH's ACP server exposes no slash commands, so plugins are triggered in plain language.
- Installing needs network access and `pnpm` on `PATH`; DSH's own message for a missing `pnpm`, an unknown package or an incompatible version appears under the plugin's row. A source that needs credentials embedded in its URL fails unless the installer authenticates it another way, as when DSH re-adds such a dependency.
- Synced versions do not follow later upgrades in the source profile; a newer version there is not offered again while `acp` declares the package.
- An agent whose environment overrides `DSH_HOME`, or whose saved arguments select a different profile, reads a home or profile that this dialog does not manage.

## Verification

- AC1 — `pnpm exec vitest run src/main/services/deepSeekHarness/__tests__/plugins.test.ts src/renderer/pages/localAgents/components/__tests__/DeepSeekHarnessPlugins.test.tsx` and Electron with an isolated DSH home: plugins from `web` and `desktop` appear with their source profile and version, and synced ones move to the installed list.
- AC2 — `DeepSeekHarnessService.test.ts` › plugin sync and Electron with DSH 0.2.2-rc.5: Sync all added `@nanmicoder/dsh-agent-teams` under the same key to `profiles/acp/package.json` and activated it; a new Code Mate DSH session's model request went from 28 tools with no `agent_teams_*` before the change to 42 tools including 14 `agent_teams_*`.
- AC3 — `plugins.test.ts` and `DeepSeekHarnessService.test.ts`: an unknown name runs no `dsh`, and neither the inventory nor the install argument contains URL user information.
- AC4 — `DeepSeekHarnessService.test.ts`, `DeepSeekHarnessPlugins.test.tsx` and Electron: the registry 404 for an unknown package appeared under its row while the other plugin installed.
- AC5 — `pnpm i18n:check`: all locales pass with the new renderer and main strings.
- AC6 — `DeepSeekHarnessService.test.ts` › stops the whole install process group on timeout: the group receives SIGTERM and SIGKILL before the call returns and before a queued retry spawns.
