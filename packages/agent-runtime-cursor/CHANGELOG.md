# @cherrystudio/agent-runtime-cursor

## 0.3.3

### Patch Changes

- [#31228](https://github.com/CherryHQ/cherry-studio/pull/31228) [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034) Thanks [@1lck](https://github.com/1lck)! - Add browser-safe MCP endpoint and skill mount contracts, Claude plugin mount adapter, and single-entry Cherry gateway wiring for Codex and Cursor.

- [#31228](https://github.com/CherryHQ/cherry-studio/pull/31228) [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034) Thanks [@1lck](https://github.com/1lck)! - Declare CLI skill mount, session MCP, turn environment, and project-config isolation capabilities for custom local-runtime Agent profiles.
- Updated dependencies [[`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034), [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034)]:
  - @cherrystudio/agent-runtime@0.3.3

## 0.3.2

### Patch Changes

- [#30708](https://github.com/CherryHQ/cherry-studio/pull/30708) [`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve optional canonical `resolvedModel` and `effort.id` on `RuntimeModelOption`, `probeClaudeModels`, and `listCursorModels`.
- Updated dependencies [[`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88)]:
  - @cherrystudio/agent-runtime@0.3.2

## 0.3.1

### Patch Changes

- [#30732](https://github.com/CherryHQ/cherry-studio/pull/30732) [`16b11cc`](https://github.com/CherryHQ/cherry-studio/commit/16b11cc5259c8085035be40a6f949e706e04d80d) Thanks [@yanglqangela](https://github.com/yanglqangela)! - Use the Cursor catalog's default variant parameters for interactive runs when the SDK returns only a model ID.
- Updated dependencies [[`64824d0`](https://github.com/CherryHQ/cherry-studio/commit/64824d0a7dc6f018936bddb0e67c54bc7385b088), [`6c07f73`](https://github.com/CherryHQ/cherry-studio/commit/6c07f7382530547222db07b4d3be6f2866fecfbe), [`0f76336`](https://github.com/CherryHQ/cherry-studio/commit/0f76336e5873ed3f32169ef505e0fd01278fcb42)]:
  - @cherrystudio/agent-runtime@0.3.1

## 0.3.0

### Minor Changes

- [#29863](https://github.com/CherryHQ/cherry-studio/pull/29863) [`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35) Thanks [@DeJeune](https://github.com/DeJeune)! - Unify `AgentRuntime` open/create generics and add measured `RuntimeCapabilities` (`refusedOptions`, `resumeSemantics`, `mcpTransports`, `mcpToolsListChanged`) across runtime packages. Unify `AcpThreadHandle`, support call-site `open(thread, configuration?)` with `session/resume` negotiation and `fresh-process-required` guards, add `createPiRuntime()`, remove redundant `startPiSession`, and declare verified capabilities on tested ACP CLI presets.

### Patch Changes

- Updated dependencies [[`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35)]:
  - @cherrystudio/agent-runtime@0.3.0

## 0.2.0

### Minor Changes

- [#29785](https://github.com/CherryHQ/cherry-studio/pull/29785) [`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4) Thanks [@DeJeune](https://github.com/DeJeune)! - Adopt existing harness resources with lifecycle leases. Add opt-in Codex App Server sharing with thread-specific event and approval routing. Preserve isolated launch defaults.

### Patch Changes

- Updated dependencies [[`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4), [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac), [`422c06c`](https://github.com/CherryHQ/cherry-studio/commit/422c06c95c10e49c9b47d0be9706be3946fe1b8a)]:
  - @cherrystudio/agent-runtime@0.2.0

## 0.1.2

### Patch Changes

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
