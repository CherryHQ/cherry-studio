# Agent Note: Controlled Node 24 managed fallback for npm Code CLIs

Status: implemented

English | [中文](2027-01-01-dsh-managed-node24-fallback.zh.md)

## Problem

In #31715, installing DeepSeek Harness (`@deepseek-ai/dsh`) from Agents failed with `EBADENGINE` on machines whose system `npm` ran Node 22. The production path went through `LocalAgentInstallService` and deliberately refused Cherry-managed runtimes, so `BinaryManager`'s `RUNTIME_DEPS.npm` (`node@22`) was never reached. Meanwhile `#28644` intentionally added `--engine-strict` and `@latest` because installing `@deepseek-ai/dsh` on Node 22 without `--engine-strict` produces a silently broken executable.

## Decision

Keep `LocalAgentInstallService` system-first and keep `BinaryManager.installByName()` rejecting Code CLI presets so general tool management never creates accidental shadow installs. Keep `npmInstallRecipe` unchanged with `@latest` and `--engine-strict`.

Upgrade `BinaryManager`'s `RUNTIME_DEPS.npm` from `node@22` to `node@24`, and add a dedicated `BinaryManager.installManagedNpmCli(name, targetVersion?)` entry for npm-backed Code CLI presets. In `installWithMise()`, `engineStrict` is derived from `backend === 'npm' && includePrerelease` (`MISE_PRERELEASE_TOOLS`), shelling out to npm with `NPM_CONFIG_ENGINE_STRICT=true` passed through `runMise()`'s `env` option. `installManagedNpmCli()` ignores custom Node pins so a stale user-pinned `node@22` cannot override `node@24`, and still re-applies an already-`applied` copy when invoked for repair (e.g., an existing Node 22 installation that failed `--version`). `runMise()` appends `stdout` when `stderr` is empty so npm `EBADENGINE` diagnostics are preserved.

In `LocalAgentInstallService`, when `systemOnly` is false and an npm Code CLI preset fails with `missing_runtime` or `incompatible_runtime` (`EBADENGINE`), fall back to `BinaryManager.installManagedNpmCli()` preserving `--engine-strict`. If the fallback fails after a system `EBADENGINE` rejection, re-throw the fallback error when it is itself `incompatible_runtime`, or combine the fallback failure with the original `EBADENGINE` detail so the UI keeps the diagnostic and classification. Extend `resolveUpgradePlan()` and `performInstall()` to upgrade existing mise-managed npm Code CLIs in place through `installManagedNpmCli()`, and inject Cherry's binary execution environment (`mergeBinaryExecutionEnv`) when probing mise-managed versions in `inspectInstalledVersion()` and launching mise-managed `dsh` in `DeepSeekHarnessService.resolveRuntime()` and `readDshVersion()`.

## Alternatives considered

Changing only `BinaryManager`'s `RUNTIME_DEPS.npm` to `node@24` has zero effect on the Agents install path because `LocalAgentInstallService` only invokes system `npm`.

Removing `--engine-strict` or `@latest` breaks the #28644 protection against `ETARGET` and silently non-functional Node 22 installs.

Keeping Agent Services strictly system-only leaves Windows and macOS users on Node 22 LTS unable to install DeepSeek Harness without manually upgrading their system Node installation.

Opening `BinaryManager.installByName()` to Code CLI presets would weaken the ownership boundary between the Dependencies panel and Agent Services.

## Consequences

Machines with only Node 22 on system PATH can install, verify, upgrade, and run DeepSeek Harness using Cherry's isolated Node 24 runtime while preserving `--engine-strict` and `EBADENGINE` error reporting. Machines with compatible system Node still install to the system environment first.

`RUNTIME_DEPS.npm` moving to `node@24` also upgrades the default runtime for `npm:` Dependencies tools (such as `npm:ntn`) and custom `npm:` tools without an explicit applied Node pin. Future `@deepseek-ai/dsh` releases that drop Node 24 support would require updating `RUNTIME_DEPS.npm` or selecting the Node major version dynamically from package `engines.node`.

## Verification

- Regression — `src/main/services/binaryManager/__tests__/BinaryManager.test.ts`: confirms `installManagedNpmCli('dsh')` resolves `node@24`, ignores custom `node@22` pins, re-applies an already-`applied` `dsh` copy on `node@24`, sets `MISE_PRERELEASES`, `MISE_NPM_SHELL_OUT`, `MISE_NPM_PACKAGE_MANAGER`, and `NPM_CONFIG_ENGINE_STRICT=true`, rejects non-npm CLIs, keeps `installByName({ name: 'dsh' })` rejected, prunes on targeted upgrades, and preserves `stdout` `EBADENGINE` diagnostics.
- Regression — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts`: confirms `dsh` falls back to `installManagedNpmCli` on system `EBADENGINE` or missing `npm`, preserves `incompatible_runtime` and `EBADENGINE` details when `systemOnly` is true or fallback fails, and checks/upgrades mise-managed `dsh` in place.
- Regression — `src/main/services/cliHost/__tests__/installRecipe.test.ts`: confirms `resolveInstallRecipe('deepseek-harness')` and `resolveCliInstallRecipe` retain `@latest` and `--engine-strict`.
- Regression — `src/main/services/deepSeekHarness/__tests__/DeepSeekHarnessService.test.ts`: confirms launching a mise-managed `dsh` injects `MISE_DATA_DIR`, `MISE_SHIMS_DIR`, and prepends Cherry's shims and `cherry.bin` directories to `PATH` while stripping managed credential env vars.
