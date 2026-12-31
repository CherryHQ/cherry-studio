# @cherrystudio/agent-runtime

## 0.3.3

### Patch Changes

- [#31228](https://github.com/CherryHQ/cherry-studio/pull/31228) [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034) Thanks [@1lck](https://github.com/1lck)! - Add browser-safe MCP endpoint and skill mount contracts, Claude plugin mount adapter, and single-entry Cherry gateway wiring for Codex and Cursor.

- [#31228](https://github.com/CherryHQ/cherry-studio/pull/31228) [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034) Thanks [@1lck](https://github.com/1lck)! - Declare CLI skill mount, session MCP, turn environment, and project-config isolation capabilities for custom local-runtime Agent profiles.

## 0.3.2

### Patch Changes

- [#30708](https://github.com/CherryHQ/cherry-studio/pull/30708) [`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve optional canonical `resolvedModel` and `effort.id` on `RuntimeModelOption`, `probeClaudeModels`, and `listCursorModels`.

## 0.3.1

### Patch Changes

- [#30554](https://github.com/CherryHQ/cherry-studio/pull/30554) [`64824d0`](https://github.com/CherryHQ/cherry-studio/commit/64824d0a7dc6f018936bddb0e67c54bc7385b088) Thanks [@1lck](https://github.com/1lck)! - Keep Unicode characters intact when trimming CLI login output to the 4,000-code-unit tail window.

- [#30640](https://github.com/CherryHQ/cherry-studio/pull/30640) [`6c07f73`](https://github.com/CherryHQ/cherry-studio/commit/6c07f7382530547222db07b4d3be6f2866fecfbe) Thanks [@1lck](https://github.com/1lck)! - Preserve explicit null nested tool results instead of replacing them with a missing-result placeholder.

- [#30697](https://github.com/CherryHQ/cherry-studio/pull/30697) [`0f76336`](https://github.com/CherryHQ/cherry-studio/commit/0f76336e5873ed3f32169ef505e0fd01278fcb42) Thanks [@DeJeune](https://github.com/DeJeune)! - Add optional `retryFrom`/`retryAt` backoff timestamps to `Activity['modelRetry']` in `@cherrystudio/agent-runtime`, and update `@cherrystudio/agent-runtime-pi` to `@earendil-works/pi-coding-agent@1.12.0` with an explicit bounded default timeout (`60_000` ms, overridable via `timeoutMs`) for standalone HTTP MCP `tools/call` requests.

## 0.3.0

### Minor Changes

- [#29863](https://github.com/CherryHQ/cherry-studio/pull/29863) [`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35) Thanks [@DeJeune](https://github.com/DeJeune)! - Unify `AgentRuntime` open/create generics and add measured `RuntimeCapabilities` (`refusedOptions`, `resumeSemantics`, `mcpTransports`, `mcpToolsListChanged`) across runtime packages. Unify `AcpThreadHandle`, support call-site `open(thread, configuration?)` with `session/resume` negotiation and `fresh-process-required` guards, add `createPiRuntime()`, remove redundant `startPiSession`, and declare verified capabilities on tested ACP CLI presets.

## 0.2.0

### Minor Changes

- [#29785](https://github.com/CherryHQ/cherry-studio/pull/29785) [`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4) Thanks [@DeJeune](https://github.com/DeJeune)! - Adopt existing harness resources with lifecycle leases. Add opt-in Codex App Server sharing with thread-specific event and approval routing. Preserve isolated launch defaults.

- [#29669](https://github.com/CherryHQ/cherry-studio/pull/29669) [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac) Thanks [@DeJeune](https://github.com/DeJeune)! - Provide a shared Node process launcher with optional host overrides. Use a host-installed Claude CLI without pulling platform binaries and add a native Pi RPC adapter with HTTP MCP tools.

- [#29710](https://github.com/CherryHQ/cherry-studio/pull/29710) [`422c06c`](https://github.com/CherryHQ/cherry-studio/commit/422c06c95c10e49c9b47d0be9706be3946fe1b8a) Thanks [@DeJeune](https://github.com/DeJeune)! - Add scoped runtime resource leases with explicit placement and ownership. Allow opt-in sharing of a routed ACP connection and reject unsupported Pi RPC placements before launch.

## 0.1.2

### Patch Changes

- [#29787](https://github.com/CherryHQ/cherry-studio/pull/29787) [`de09b40`](https://github.com/CherryHQ/cherry-studio/commit/de09b404e086efd2d424535d542098ded85dab75) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve creation and overwrite evidence from Claude Code and ACP harnesses so clients can show verified line counts for file writes. Locate ACP edits using recorded file snapshots when the harness supplies no coordinates.

## 0.1.1

### Patch Changes

- [#29673](https://github.com/CherryHQ/cherry-studio/pull/29673) [`fef3a47`](https://github.com/CherryHQ/cherry-studio/commit/fef3a47042df4e487993dff2cfe3ba532868333c) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Expose partial edits so clients can distinguish requested changes from recorded file edits.

- [#29762](https://github.com/CherryHQ/cherry-studio/pull/29762) [`9d12e2d`](https://github.com/CherryHQ/cherry-studio/commit/9d12e2d5e68bf0bb1645aeec42a5f5fd2f384937) Thanks [@1lck](https://github.com/1lck)! - Add declarative `CliSelfUpgrade` support and native self-upgrade declarations for Claude Code and OpenCode.

## 0.1.0

### Minor Changes

- [#29635](https://github.com/CherryHQ/cherry-studio/pull/29635) [`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc) Thanks [@DeJeune](https://github.com/DeJeune)! - Initial public release of the Cherry Studio agent runtime contracts and adapters.
