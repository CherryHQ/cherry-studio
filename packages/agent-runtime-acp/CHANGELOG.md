# @cherrystudio/agent-runtime-acp

## 0.3.4

### Patch Changes

- Updated dependencies [[`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034), [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034)]:
  - @cherrystudio/agent-runtime@0.3.3

## 0.3.3

### Patch Changes

- Updated dependencies [[`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88)]:
  - @cherrystudio/agent-runtime@0.3.2

## 0.3.2

### Patch Changes

- [#30525](https://github.com/CherryHQ/cherry-studio/pull/30525) [`571af00`](https://github.com/CherryHQ/cherry-studio/commit/571af0084335b496e16b2c60a3b496508af24fb2) Thanks [@1lck](https://github.com/1lck)! - Keep Unicode characters intact when trimming the ACP child process stderr tail to 4,000 UTF-16 code units.
- Updated dependencies [[`64824d0`](https://github.com/CherryHQ/cherry-studio/commit/64824d0a7dc6f018936bddb0e67c54bc7385b088), [`6c07f73`](https://github.com/CherryHQ/cherry-studio/commit/6c07f7382530547222db07b4d3be6f2866fecfbe), [`0f76336`](https://github.com/CherryHQ/cherry-studio/commit/0f76336e5873ed3f32169ef505e0fd01278fcb42)]:
  - @cherrystudio/agent-runtime@0.3.1

## 0.3.1

### Patch Changes

- [#30035](https://github.com/CherryHQ/cherry-studio/pull/30035) [`e509dd3`](https://github.com/CherryHQ/cherry-studio/commit/e509dd3f588b328880005cf1401599b226c9ba4a) Thanks [@1lck](https://github.com/1lck)! - Recognize AskUserQuestion tool names from MCP servers whose names contain underscores by stripping the `mcp__<server>__` prefix up to the first `__` separator.

## 0.3.0

### Minor Changes

- [#29865](https://github.com/CherryHQ/cherry-studio/pull/29865) [`c188fcf`](https://github.com/CherryHQ/cherry-studio/commit/c188fcfecb549ce54205f32f95d6c1b231f77015) Thanks [@DeJeune](https://github.com/DeJeune)! - Rename `AcpDesktopEvents` to `AcpSessionEvents`, fold host-agnostic session event and client options into `AcpRuntimeOptions`, and advertise ACP `session` capabilities (`compaction`, `notices`, boolean `configOptions`) uniformly for all `createAcpRuntime` and `connectAcpStdio` callers.

- [#29863](https://github.com/CherryHQ/cherry-studio/pull/29863) [`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35) Thanks [@DeJeune](https://github.com/DeJeune)! - Unify `AgentRuntime` open/create generics and add measured `RuntimeCapabilities` (`refusedOptions`, `resumeSemantics`, `mcpTransports`, `mcpToolsListChanged`) across runtime packages. Unify `AcpThreadHandle`, support call-site `open(thread, configuration?)` with `session/resume` negotiation and `fresh-process-required` guards, add `createPiRuntime()`, remove redundant `startPiSession`, and declare verified capabilities on tested ACP CLI presets.

### Patch Changes

- [#29950](https://github.com/CherryHQ/cherry-studio/pull/29950) [`5594359`](https://github.com/CherryHQ/cherry-studio/commit/5594359857cd2704916dd886fd08b69bcf9bec1e) Thanks [@DeJeune](https://github.com/DeJeune)! - Report the `placed` input fact when ACP mid-turn steers are immediately dispatched (`steerWithPrompt`) or injected (`outcome: "injected"` / `craft/drainMidTurnQueue`) so hosts can place them on the session timeline.
- Updated dependencies [[`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35)]:
  - @cherrystudio/agent-runtime@0.3.0

## 0.2.0

### Minor Changes

- [#29798](https://github.com/CherryHQ/cherry-studio/pull/29798) [`c264ae0`](https://github.com/CherryHQ/cherry-studio/commit/c264ae073dd3a3f4848decd190c689a9a4e343c9) Thanks [@DeJeune](https://github.com/DeJeune)! - Declare which ACP CLI presets support concurrent sessions and how hosts can scope MCP servers when sharing a process.

- [#29798](https://github.com/CherryHQ/cherry-studio/pull/29798) [`c264ae0`](https://github.com/CherryHQ/cherry-studio/commit/c264ae073dd3a3f4848decd190c689a9a4e343c9) Thanks [@DeJeune](https://github.com/DeJeune)! - Support a separate desktop observer per native ACP session on one stdio connection. Releasing a scoped observer detaches its session while other sessions remain available.

- [#29669](https://github.com/CherryHQ/cherry-studio/pull/29669) [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac) Thanks [@DeJeune](https://github.com/DeJeune)! - Provide a shared Node process launcher with optional host overrides. Use a host-installed Claude CLI without pulling platform binaries and add a native Pi RPC adapter with HTTP MCP tools.

- [#29710](https://github.com/CherryHQ/cherry-studio/pull/29710) [`422c06c`](https://github.com/CherryHQ/cherry-studio/commit/422c06c95c10e49c9b47d0be9706be3946fe1b8a) Thanks [@DeJeune](https://github.com/DeJeune)! - Add scoped runtime resource leases with explicit placement and ownership. Allow opt-in sharing of a routed ACP connection and reject unsupported Pi RPC placements before launch.

### Patch Changes

- Updated dependencies [[`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4), [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac), [`422c06c`](https://github.com/CherryHQ/cherry-studio/commit/422c06c95c10e49c9b47d0be9706be3946fe1b8a)]:
  - @cherrystudio/agent-runtime@0.2.0

## 0.1.2

### Patch Changes

- [#29787](https://github.com/CherryHQ/cherry-studio/pull/29787) [`de09b40`](https://github.com/CherryHQ/cherry-studio/commit/de09b404e086efd2d424535d542098ded85dab75) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve creation and overwrite evidence from Claude Code and ACP harnesses so clients can show verified line counts for file writes. Locate ACP edits using recorded file snapshots when the harness supplies no coordinates.
- Updated dependencies [[`de09b40`](https://github.com/CherryHQ/cherry-studio/commit/de09b404e086efd2d424535d542098ded85dab75)]:
  - @cherrystudio/agent-runtime@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [[`fef3a47`](https://github.com/CherryHQ/cherry-studio/commit/fef3a47042df4e487993dff2cfe3ba532868333c), [`9d12e2d`](https://github.com/CherryHQ/cherry-studio/commit/9d12e2d5e68bf0bb1645aeec42a5f5fd2f384937)]:
  - @cherrystudio/agent-runtime@0.1.1

## 0.1.0

### Minor Changes

- [#29635](https://github.com/CherryHQ/cherry-studio/pull/29635) [`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc) Thanks [@DeJeune](https://github.com/DeJeune)! - Initial public release of the Cherry Studio agent runtime contracts and adapters.

### Patch Changes

- Updated dependencies [[`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc)]:
  - @cherrystudio/agent-runtime@0.1.0
