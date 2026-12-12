# Agent Note: Node-provided npm/npx in the managed toolchain

Status: implemented

English | [中文](2026-12-05-node-provided-npm.zh.md)

## Problem

`mise ls --json npm` is empty when npm ships inside the active `node` install, while `mise which npm` resolves into that install (`Toolchain/mise/installs/node/22.23.5/...`). BinaryManager required an independent active entry, so an npm snapshot degraded to `conflict`: installs failed with `Tool installed but not runnable: npm`, removal was blocked as `cannot be safely removed`, and every `npm:` Code CLI install ended in `missing_runtime: npm`.

## Decision

Treat `npm`/`npx` as provided by the active `node` install instead of as independent entries. Snapshots prove them against the provider install (`applied` when the shim resolves inside the active provider, otherwise `broken`/`absent`) and never report `conflict` for them. Install adopts a runnable provider target and otherwise ensures the `node` provider (`node@22` default, pinned custom node honored) without running `mise use npm`. An explicit version on a provider-only alias is rejected before mutating node; a directly installed entry keeps the normal exact-recipe path. Removal of a provider alias with no independent entry drops the definition without touching the provider. Inventory reports provider-backed entries as `ready` without misreporting the node version as the npm version, and latest-version queries skip them. Code CLI system installs keep the system-only policy but now return actionable guidance (system Node.js or the Advanced executable-path override; `UV_TOOL_DIR`/`UV_TOOL_BIN_DIR` for uv-managed targets).

## Alternatives considered

- Install `npm` as an independent mise tool (`mise use -g npm@x`): creates a shadow entry mise does not track for node-bundled npm and diverges from the shipped toolchain.
- Silently fall back Code CLI installs to managed npm: violates the system-only install invariant that refuses redirects into Cherry's managed environment.
- Keep bare `missing_runtime: npm`: leaves users with no discoverable next step when only the managed toolchain exists.

## Consequences

Provider-backed npm/npx cards stay retryable and removable; removing the alias never uninstalls `node`. Version pins on a provider-only alias are rejected actionably before mutating node; unversioned aliases adopt a runnable provider target or ensure the node provider, while directly installed entries stay on the exact-recipe repair path. `mise latest npm` is no longer queried for provider aliases. Code CLI `missing_runtime`/`managed_runtime` failures now carry guidance to install system Node.js (or set `UV_TOOL_DIR`/`UV_TOOL_BIN_DIR` outside the managed tree for uv) or set an executable override.

## Verification

- Regression — `pnpm vitest run src/main/services/binaryManager/__tests__/BinaryManager.test.ts src/main/services/codeCli/__tests__/LocalAgentInstallService.test.ts`: 349 passed, 16 skipped, including node-provided npm applied/broken snapshots, alias removal without touching node, and inventory ready without version misreport.
- Regression — `pnpm vitest run src/main/services/binaryManager/__tests__/BinaryManager.test.ts src/main/services/binaryManager/__tests__/BinaryManager.integration.test.ts src/main/services/codeCli/__tests__/LocalAgentInstallService.test.ts src/renderer/pages/settings/DependenciesSettings/__tests__/EnvironmentDependencies.test.tsx`: 418 passed, 19 skipped.
- Regression — `pnpm docs:check`: links, structure, frontmatter, notes, pairing, terminology, and index all pass.
