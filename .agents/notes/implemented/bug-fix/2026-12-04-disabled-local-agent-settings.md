# Agent Note: Disabled preset agents stay configurable in Agent Services

Status: implemented

English | [中文](2026-12-04-disabled-local-agent-settings.zh.md)

## Problem

Disabling a preset local agent archives its Agent row. The Agent Services details view then disabled the Advanced settings entry for archived presets and refused to open the editor, so a disabled agent could not be restored from settings and its detected CLI could not be uninstalled there. Users read this as bundled Claude Code, Codex, and Cursor agents that can neither be enabled nor removed (CherryHQ/cherry-studio#26052).

Separately, installing Pi, Kimi, and other npm/uv agents failed with a managed-environment error that named no path and no corrective step, while opencode installed through the same policy into the system environment.

## Decision

- Archived preset agents keep the Advanced settings entry enabled. Opening settings, restoring (save re-enables), and uninstalling a detected system CLI all work while the agent is disabled.
- Every `managed_runtime` install failure now carries the offending managed path as `detail`, and the message tells the user to point the package manager at a system install location instead. Registry-installed agents (e.g. opencode) go through the same managed-environment guard as preset npm packages.

## Alternatives considered

- Hide uninstall for disabled agents and rely on the enable toggle for restore: rejected because the toggle cannot restore an agent whose CLI is not installed, and uninstall would stay unreachable behind the disabled settings entry.
- Route Agent Services installs into the Cherry-managed toolchain instead of blocking: rejected because these installs are system-wide by design (they affect other apps using the same CLI); the Dependencies view owns managed installs.

## Consequences

Preset rows remain permanent; disabling archives the Agent and uninstall removes only the detected system CLI. Installations with a `bundled` detection source still expose no uninstall control, consistent with [the SDK-fallback note](2026-11-28-claude-cli-sdk-fallback.md): Cherry Studio does not remove its own shipped binaries through the package-manager path.

## Verification

- Regression — `pnpm test:main src/main/services/codeCli/__tests__/LocalAgentInstallService.test.ts -t "managed"`: 8 pass, covering the managed global-prefix, managed manager-command, and opencode-registry cases, each reporting `managed_runtime` with the managed path as `detail`.
- Regression — `pnpm test:renderer src/renderer/pages/code/components/__tests__/LocalAgentDirectory.test.tsx -t "archived agent"` (2 pass) and `-t "keeps uninstall reachable for a disabled preset agent"` (1 pass): the settings entry stays enabled for an archived preset agent, the dialog opens, and Uninstall is offered when a CLI path is detected.
- `pnpm i18n:check`, `pnpm typecheck:node`, `pnpm typecheck:web`, oxlint/ESLint/oxfmt on the touched files: clean.
