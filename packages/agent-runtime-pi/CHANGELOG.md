# @cherrystudio/agent-runtime-pi

## 0.2.3

### Patch Changes

- Updated dependencies [[`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034), [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034)]:
  - @cherrystudio/agent-runtime@0.3.3

## 0.2.2

### Patch Changes

- Updated dependencies [[`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88)]:
  - @cherrystudio/agent-runtime@0.3.2

## 0.2.1

### Patch Changes

- [#30697](https://github.com/CherryHQ/cherry-studio/pull/30697) [`0f76336`](https://github.com/CherryHQ/cherry-studio/commit/0f76336e5873ed3f32169ef505e0fd01278fcb42) Thanks [@DeJeune](https://github.com/DeJeune)! - Add optional `retryFrom`/`retryAt` backoff timestamps to `Activity['modelRetry']` in `@cherrystudio/agent-runtime`, and update `@cherrystudio/agent-runtime-pi` to `@earendil-works/pi-coding-agent@1.12.0` with an explicit bounded default timeout (`60_000` ms, overridable via `timeoutMs`) for standalone HTTP MCP `tools/call` requests.
- Updated dependencies [[`64824d0`](https://github.com/CherryHQ/cherry-studio/commit/64824d0a7dc6f018936bddb0e67c54bc7385b088), [`6c07f73`](https://github.com/CherryHQ/cherry-studio/commit/6c07f7382530547222db07b4d3be6f2866fecfbe), [`0f76336`](https://github.com/CherryHQ/cherry-studio/commit/0f76336e5873ed3f32169ef505e0fd01278fcb42)]:
  - @cherrystudio/agent-runtime@0.3.1

## 0.2.0

### Minor Changes

- [#29863](https://github.com/CherryHQ/cherry-studio/pull/29863) [`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35) Thanks [@DeJeune](https://github.com/DeJeune)! - Unify `AgentRuntime` open/create generics and add measured `RuntimeCapabilities` (`refusedOptions`, `resumeSemantics`, `mcpTransports`, `mcpToolsListChanged`) across runtime packages. Unify `AcpThreadHandle`, support call-site `open(thread, configuration?)` with `session/resume` negotiation and `fresh-process-required` guards, add `createPiRuntime()`, remove redundant `startPiSession`, and declare verified capabilities on tested ACP CLI presets.

### Patch Changes

- Updated dependencies [[`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35)]:
  - @cherrystudio/agent-runtime@0.3.0

## 0.1.0

### Minor Changes

- [#29785](https://github.com/CherryHQ/cherry-studio/pull/29785) [`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4) Thanks [@DeJeune](https://github.com/DeJeune)! - Adopt existing harness resources with lifecycle leases. Add opt-in Codex App Server sharing with thread-specific event and approval routing. Preserve isolated launch defaults.

- [#29669](https://github.com/CherryHQ/cherry-studio/pull/29669) [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac) Thanks [@DeJeune](https://github.com/DeJeune)! - Provide a shared Node process launcher with optional host overrides. Use a host-installed Claude CLI without pulling platform binaries and add a native Pi RPC adapter with HTTP MCP tools.

- [#29710](https://github.com/CherryHQ/cherry-studio/pull/29710) [`422c06c`](https://github.com/CherryHQ/cherry-studio/commit/422c06c95c10e49c9b47d0be9706be3946fe1b8a) Thanks [@DeJeune](https://github.com/DeJeune)! - Add scoped runtime resource leases with explicit placement and ownership. Allow opt-in sharing of a routed ACP connection and reject unsupported Pi RPC placements before launch.

### Patch Changes

- Updated dependencies [[`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4), [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac), [`422c06c`](https://github.com/CherryHQ/cherry-studio/commit/422c06c95c10e49c9b47d0be9706be3946fe1b8a)]:
  - @cherrystudio/agent-runtime@0.2.0
