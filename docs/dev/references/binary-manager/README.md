---
description: BinaryManager domain contract — ownership, snapshot/application model, compiled invariants, anti-patterns, and navigation
sources:
  - src/main/services/binaryManager/BinaryManager.ts
  - src/main/services/binaryManager/claudeNpm.ts
  - src/main/services/binaryManager/pythonRuntime.ts
  - src/main/services/binaryManager/systemToolLocations.ts
  - src/shared/data/presets/binaryTools.ts
  - src/main/ipc/handlers/binary.ts
  - scripts/download-binaries.js
---

# BinaryManager Reference

English | [中文](README.zh.md)

`BinaryManager` is the lifecycle service that acquires and manages single-file third-party CLI binaries through [mise](https://mise.jdx.dev). It owns the custom tool registry, availability snapshots, and isolated mise/uv process orchestration; domain services own CLI execution, configuration, and health checks.

## Ownership & ACL

- **Lifecycle & orchestration (`@ref src/main/services/binaryManager/BinaryManager.ts#BinaryManager`)**: Sole authority for `getToolSnapshots()`, `installByName()`, `addCustomTool()`, `removeTool()`, installed-size scanning, and the isolated mise environment (`buildIsolatedEnv()`, `feature.binary.install_settings`).
- **Fixed catalog vs. custom registry**: Fixed tools (`PRESETS_BINARY_TOOLS` and Code CLIs) live in code-owned `FIXED_CATALOG` and write zero Preference. User-added custom tools (`CustomToolDefinition`) persist in `feature.binary.tools` Preference — written exclusively by main, with a one-time post-`onAllReady` `normalizeCustomDefinitions()` hygiene pass that never mutates the filesystem.
- **Domain-owned exceptions**: `LocalAgentInstallService` owns system-first installation of Code CLI presets (never routed through `installByName()`), and may fall back to `BinaryManager.installManagedNpmCli()` (using Cherry's isolated Node 24 runtime with `NPM_CONFIG_ENGINE_STRICT=true`) when system `npm` is missing or rejects an npm Code CLI preset with `EBADENGINE`, or when upgrading an existing mise-managed npm Code CLI; local model weights and shared inference runtimes belong to `LocalModelService`, not `BinaryManager`. The bundled `mise` binary is internal infrastructure, not a managed tool.
- **Session caches & IPC**: `feature.binary.install_states`, `feature.binary.latest_versions`, and `feature.binary.installed_sizes` are main-owned internal caches. Renderer controls route through IpcApi (`src/shared/ipc/schemas/binary.ts`, `src/main/ipc/handlers/binary.ts`) and refresh on `binary.availability_changed`.

## Domain model

Each `BinaryToolSnapshot` (`@ref src/shared/types/binary.ts#BinaryToolSnapshot`) separates runnable `availability` from exact managed `application`, alongside optional `definition` and transient `operation`:

```ts type-equiv from="src/shared/types/binary.ts#BinaryAvailability"
type ManagedBinaryAvailability =
  | { source: 'mise'; path: string; version?: string }
  | { source: 'bundled'; path: string; version?: string }
  | { source: 'system'; path: string }
  | { source: 'none' }
```

```ts type-equiv from="src/shared/types/binary.ts#BinaryApplication"
type ManagedBinaryApplication =
  | { status: 'applied'; version?: string }
  | { status: 'broken'; version?: string }
  | { status: 'absent' }
  | { status: 'conflict' }
  | { status: 'unknown'; reason: 'backend_unavailable' | 'query_failed'; message?: string }
```

- **Authorization split**: `availability` authorizes execution (`mise` shim → bundled `cherry.bin` → login-shell PATH for general tools; system-first for Local Agent CLIs); `application` authorizes backend mutation. External (bundled/system) executables are never updated or removed.
- **Portable definitions vs. machine state**: Backup/restore transports `feature.binary.tools` only; each machine derives `application` and `availability` locally without startup auto-install or `state.json`.
- **Weakly consistent snapshots**: `getToolSnapshots()` does not block on the mutation mutex; consumers refresh on `binary.availability_changed` and branch mutations on `application`.

## Invariants

- `INV-BINARY-MANAGER-01` — `feature.binary.tools` is written exclusively by main (`addCustomTool` / `removeTool`) with a strict name↔spec bijection under the mutation lock; `installByName()` and startup never write Preference or mutate the filesystem. (Enforced by: `src/main/services/binaryManager/__tests__/BinaryManager.test.ts`, `src/main/ipc/handlers/__tests__/binaryCustomNames.test.ts`)
- `INV-BINARY-MANAGER-02` — `application` and `availability` are computed independently; `applied` requires an active mise entry plus an accessible shim resolved by `mise which`, and `conflict`/`unknown` states fail closed on mutation. (Enforced by: `src/main/services/binaryManager/__tests__/BinaryManager.test.ts`)
- `INV-BINARY-MANAGER-03` — Removal fails closed with a typed `cleanup_blocked` result and retains the custom definition whenever backend cleanup cannot be verified or installed `npm:`/`pipx:` dependents block `node`/`python` runtime removal; fixed tools reject `definitionOnly`. (Enforced by: `src/main/services/binaryManager/__tests__/BinaryManager.test.ts`)
- `INV-BINARY-MANAGER-04` — System PATH discovery excludes Cherry's application and managed-tool directories, and POSIX interactive login-shell fallback appends only new PATH entries without importing other variables or hiding verified alternatives. (Enforced by: `src/main/services/binaryManager/__tests__/BinaryManager.test.ts`)
- `INV-BINARY-MANAGER-05` — Python for `pipx:` tools is provisioned via bundled `uv` into `feature.binary.data.uv_python` rather than mise's GitHub-hosted Python, verifying `--version` before use and running `mise unuse -g --no-prune python` afterward. (Enforced by: `src/main/services/binaryManager/__tests__/pythonRuntime.test.ts`)
- `INV-BINARY-MANAGER-06` — Installed-size scans run iteratively under bounded concurrency, node, and time budgets without holding the mutation mutex, never traverse child symlinks/junctions, and discard stale results across mutations. (Enforced by: `src/main/services/binaryManager/__tests__/BinaryManager.installedSizes.test.ts`, `src/main/services/binaryManager/__tests__/toolInstalledSize.test.ts`)
- `INV-BINARY-MANAGER-07` — On Windows ARM64, the fixed `claude` recipe installs the verified `@anthropic-ai/claude-code-win32-arm64` archive via mise's HTTP backend honoring npm registry fallback rules without requiring Node or npm. (Enforced by: `src/main/services/binaryManager/__tests__/claudeArm64Install.test.ts`, `src/main/services/binaryManager/__tests__/claudeNpm.test.ts`)
- `INV-BINARY-MANAGER-08` — `installBinaryAgent` rejects any registry entry missing `recipe.sha256` before downloading, creating directories, or calling `chmod`; no unverified binary archive is ever extracted or published. (Enforced by: `src/main/services/cliHost/__tests__/installBinary.test.ts`)

## Deprecated & Anti-patterns

- **No `state.json` or startup reconcile**: Never auto-install binaries on startup or persist machine-local application facts in Preference.
- **No `BinaryBackend` wrapper or consumer-side mise calls**: Never shell out to `mise`, write `feature.binary.tools`, or scan binary directories from consumer services; call `BinaryManager` and `application.getPath()`.
- **No ambient GitHub token forwarding**: `buildIsolatedEnv()` never forwards `GITHUB_TOKEN`/`GH_TOKEN`; opt in only via `feature.binary.install_settings.githubToken` or `CHERRY_GITHUB_TOKEN`.
- **No shadow installs or `availability`-driven mutation**: Never route `LocalAgentInstallService` through `installByName()` (use only the controlled `installManagedNpmCli()` fallback for npm Code CLI presets when system `npm` is missing, rejects with `EBADENGINE`, or upgrades an existing mise-managed copy), never drive Update/Uninstall from `availability` alone, and never offer `definitionOnly` before a typed `cleanup_blocked` result.

## Documentation map

| Document | Scope |
| --- | --- |
| [Operations, Snapshots, and Recipes](./operations-and-snapshots.md) | Snapshot derivation, installed-size cache, UI action & failure matrices, Python/`pipx:`, mirrors, dev cache hard-linking, and adding/consuming tools |
| [Packaging Hook Reference](../../../../scripts/packaging/README.md) | Build-time `--packaging` asset verification and cache interface for `scripts/download-binaries.js` |
| [Local Agent Runtime](../ai/local-agent-runtime.md) | Code CLI discovery and `LocalAgentInstallService` system-install ownership |
| [ProcessManager Reference](../process-manager/README.md) | Tracking externally spawned long-lived child processes vs. `BinaryManager` acquisition |
| [Service Lifecycle](../lifecycle/README.md) | `BaseService`, `@ServicePhase`, and main-process service ownership |
| [Data Layer](../data/README.md) | Preferences (`feature.binary.*`) and internal session caches |
