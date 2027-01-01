# @cherrystudio/agent-runtime-antigravity-acp

## 0.3.6

### Patch Changes

- Updated dependencies [[`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034), [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034)]:
  - @cherrystudio/agent-runtime@0.3.3
  - @cherrystudio/agent-runtime-acp@0.3.4

## 0.3.5

### Patch Changes

- Updated dependencies [[`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88)]:
  - @cherrystudio/agent-runtime@0.3.2
  - @cherrystudio/agent-runtime-acp@0.3.3

## 0.3.4

### Patch Changes

- Updated dependencies [[`571af00`](https://github.com/CherryHQ/cherry-studio/commit/571af0084335b496e16b2c60a3b496508af24fb2), [`64824d0`](https://github.com/CherryHQ/cherry-studio/commit/64824d0a7dc6f018936bddb0e67c54bc7385b088), [`6c07f73`](https://github.com/CherryHQ/cherry-studio/commit/6c07f7382530547222db07b4d3be6f2866fecfbe), [`0f76336`](https://github.com/CherryHQ/cherry-studio/commit/0f76336e5873ed3f32169ef505e0fd01278fcb42)]:
  - @cherrystudio/agent-runtime-acp@0.3.2
  - @cherrystudio/agent-runtime@0.3.1

## 0.3.3

### Patch Changes

- [#30218](https://github.com/CherryHQ/cherry-studio/pull/30218) [`a02c1b4`](https://github.com/CherryHQ/cherry-studio/commit/a02c1b4cf73414202f2a0ce1966c862345907f82) Thanks [@1lck](https://github.com/1lck)! - Keep Antigravity subagent descriptions and tool titles from emitting half a surrogate pair when truncated.

## 0.3.2

### Patch Changes

- [#30208](https://github.com/CherryHQ/cherry-studio/pull/30208) [`29e6c5d`](https://github.com/CherryHQ/cherry-studio/commit/29e6c5d8d90f9eb7ed4ef9c3dcbc7351d4629983) Thanks [@1lck](https://github.com/1lck)! - Keep Antigravity permission questions, option labels, and security warnings from emitting half a surrogate pair when truncated.

## 0.3.1

### Patch Changes

- Updated dependencies [[`e509dd3`](https://github.com/CherryHQ/cherry-studio/commit/e509dd3f588b328880005cf1401599b226c9ba4a)]:
  - @cherrystudio/agent-runtime-acp@0.3.1

## 0.3.0

### Minor Changes

- [#29863](https://github.com/CherryHQ/cherry-studio/pull/29863) [`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35) Thanks [@DeJeune](https://github.com/DeJeune)! - Unify `AgentRuntime` open/create generics and add measured `RuntimeCapabilities` (`refusedOptions`, `resumeSemantics`, `mcpTransports`, `mcpToolsListChanged`) across runtime packages. Unify `AcpThreadHandle`, support call-site `open(thread, configuration?)` with `session/resume` negotiation and `fresh-process-required` guards, add `createPiRuntime()`, remove redundant `startPiSession`, and declare verified capabilities on tested ACP CLI presets.

### Patch Changes

- [#29968](https://github.com/CherryHQ/cherry-studio/pull/29968) [`36a657d`](https://github.com/CherryHQ/cherry-studio/commit/36a657d593043ee5c968ba2dcceed8316ba5cf08) Thanks [@DeJeune](https://github.com/DeJeune)! - Clear Antigravity background tasks when transcript `SYSTEM_MESSAGE` lines report canceled/failed/stopped tasks or server restarts, and ignore completed `GENERIC` tool outputs that incidentally quote the background-task banner.
- Updated dependencies [[`c188fcf`](https://github.com/CherryHQ/cherry-studio/commit/c188fcfecb549ce54205f32f95d6c1b231f77015), [`5594359`](https://github.com/CherryHQ/cherry-studio/commit/5594359857cd2704916dd886fd08b69bcf9bec1e), [`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35)]:
  - @cherrystudio/agent-runtime-acp@0.3.0
  - @cherrystudio/agent-runtime@0.3.0

## 0.2.0

### Minor Changes

- [#29798](https://github.com/CherryHQ/cherry-studio/pull/29798) [`c264ae0`](https://github.com/CherryHQ/cherry-studio/commit/c264ae073dd3a3f4848decd190c689a9a4e343c9) Thanks [@DeJeune](https://github.com/DeJeune)! - Declare which ACP CLI presets support concurrent sessions and how hosts can scope MCP servers when sharing a process.

### Patch Changes

- Updated dependencies [[`c264ae0`](https://github.com/CherryHQ/cherry-studio/commit/c264ae073dd3a3f4848decd190c689a9a4e343c9), [`c264ae0`](https://github.com/CherryHQ/cherry-studio/commit/c264ae073dd3a3f4848decd190c689a9a4e343c9), [`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4), [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac), [`422c06c`](https://github.com/CherryHQ/cherry-studio/commit/422c06c95c10e49c9b47d0be9706be3946fe1b8a)]:
  - @cherrystudio/agent-runtime-acp@0.2.0
  - @cherrystudio/agent-runtime@0.2.0

## 0.1.2

### Patch Changes

- Updated dependencies [[`de09b40`](https://github.com/CherryHQ/cherry-studio/commit/de09b404e086efd2d424535d542098ded85dab75)]:
  - @cherrystudio/agent-runtime@0.1.2
  - @cherrystudio/agent-runtime-acp@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [[`fef3a47`](https://github.com/CherryHQ/cherry-studio/commit/fef3a47042df4e487993dff2cfe3ba532868333c), [`9d12e2d`](https://github.com/CherryHQ/cherry-studio/commit/9d12e2d5e68bf0bb1645aeec42a5f5fd2f384937)]:
  - @cherrystudio/agent-runtime@0.1.1
  - @cherrystudio/agent-runtime-acp@0.1.1

## 0.1.0

### Minor Changes

- [#29635](https://github.com/CherryHQ/cherry-studio/pull/29635) [`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc) Thanks [@DeJeune](https://github.com/DeJeune)! - Initial public release of the Cherry Studio agent runtime contracts and adapters.

### Patch Changes

- Updated dependencies [[`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc)]:
  - @cherrystudio/agent-runtime-acp@0.1.0
  - @cherrystudio/agent-runtime@0.1.0
