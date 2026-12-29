# Agent Note: Disabled preset agents stay configurable in Agent Services

Status: implemented

English | [中文](2026-12-04-disabled-local-agent-settings.zh.md)

## Problem

Disabling a preset local agent archives its Agent row. The Agent Services details view then disabled the Advanced settings entry for archived presets and refused to open the editor, so a disabled agent could not be restored from settings and its detected CLI could not be uninstalled there. Users read this as bundled Claude Code, Codex, and Cursor agents that can neither be enabled nor removed (CherryHQ/cherry-studio#26052).

Separately, installing Pi, Kimi, and other npm/uv agents failed with a managed-environment error that named no path and no corrective step.

## Decision

- Archived preset agents keep the Advanced settings entry enabled. Opening settings, restoring (save re-enables), and uninstalling an eligible detected CLI (a system or mise installation) all work while the agent is disabled. Restore accepts edited launch settings for presets as well as custom agents, so the Advanced settings Enable action persists executable, args, env, and browser-control edits while restoring the same agent.
- Managed-environment install and package-upgrade failures now distinguish the offending path: a Cherry-managed manager executable reports `managed_executable` and asks for a system manager executable, while a managed install destination reports `managed_runtime` with the managed target as `detail` and asks to point the manager at a system install location instead. Registry-installed agents that use an npm/uv distribution go through the same managed-environment guard as preset npm packages.

## Alternatives considered

- Hide uninstall for disabled agents and rely on the enable toggle for restore: rejected because the toggle cannot restore an agent whose CLI is not installed, and uninstall would stay unreachable behind the disabled settings entry.
- Route Agent Services installs into the Cherry-managed toolchain instead of blocking: rejected because these installs are system-wide by design (they affect other apps using the same CLI); the Dependencies view owns managed installs.

## Consequences

Preset rows remain permanent; disabling archives the Agent and uninstall removes only the eligible detected CLI (a system or mise installation). Installations with a `bundled` detection source still expose no uninstall control, consistent with [the SDK-fallback note](2026-11-28-claude-cli-sdk-fallback.md): Cherry Studio does not remove its own shipped binaries through the package-manager path.

## Verification

- Regression — `pnpm test:main src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts -t "managed"`: 9 pass, covering the managed global-prefix (`managed_runtime`), managed manager-command (`managed_executable`), and registry-resolved npm cases, each reporting the managed path as `detail`. Binary-only registry entries (e.g. production OpenCode) take the binary route before the npm/uv guard by design.
- Regression — `pnpm test:renderer src/renderer/pages/localAgents/components/__tests__/LocalAgentDirectory.test.tsx -t "archived agent"` (2 pass), `-t "restores an archived preset agent with edited launch settings via Enable"` (1 pass), and `-t "keeps uninstall reachable for a disabled preset agent"` (1 pass): the settings entry stays enabled for an archived preset agent, the dialog opens, Enable restores with edited launch settings, and Uninstall is offered when a CLI path is detected.
- Regression — `pnpm vitest run --project main src/main/ai/agents/__tests__/AgentJobsService.test.ts -t "executable override"`: 1 pass with the fix; with the `AgentProviderService` gateway-strip reverted the same test fails (`expected 'test-provider::test-model' to be undefined`), proving it distinguishes the fault. The restored Kilo preset falls back to the CLI's own model (`native-default`) instead of retaining an unlaunchable Cherry gateway selection.
- Regression — `pnpm vitest run --project main src/main/ai/agents/__tests__/AgentJobsService.test.ts -t "restores an archived preset with edited launch settings and browser policy"`: 1 pass with the fix, reading the edited settings and browser policy back from SQLite storage; with `browserControl` deliberately dropped in `restoreAgentTx` the same test fails (`expected "browserControl": "disabled", received undefined`) and passes again once the fault is reverted, proving the persistence test distinguishes that fault.
- `pnpm i18n:check`, `pnpm typecheck:node`, `pnpm typecheck:web`, oxlint/ESLint/oxfmt on the touched files: clean.
