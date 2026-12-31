# @cherrystudio/agent-runtime-claude-code

## 0.3.5

### Patch Changes

- [#31228](https://github.com/CherryHQ/cherry-studio/pull/31228) [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034) Thanks [@1lck](https://github.com/1lck)! - Add browser-safe MCP endpoint and skill mount contracts, Claude plugin mount adapter, and single-entry Cherry gateway wiring for Codex and Cursor.

- [#31228](https://github.com/CherryHQ/cherry-studio/pull/31228) [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034) Thanks [@1lck](https://github.com/1lck)! - Declare CLI skill mount, session MCP, turn environment, and project-config isolation capabilities for custom local-runtime Agent profiles.
- Updated dependencies [[`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034), [`3df932e`](https://github.com/CherryHQ/cherry-studio/commit/3df932e5b1285945ccaee97179ee26eab21a3034)]:
  - @cherrystudio/agent-runtime@0.3.3

## 0.3.4

### Patch Changes

- [#23602](https://github.com/CherryHQ/cherry-studio/pull/23602) [`4412809`](https://github.com/CherryHQ/cherry-studio/commit/44128094c21e23f52854a00c6dfe15d4a0b21952) Thanks [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)! - Read the AskUserQuestion option recommendation flags through a plain-record view so the SDK option type no longer fails typecheck.

## 0.3.3

### Patch Changes

- [#30708](https://github.com/CherryHQ/cherry-studio/pull/30708) [`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve optional canonical `resolvedModel` and `effort.id` on `RuntimeModelOption`, `probeClaudeModels`, and `listCursorModels`.
- Updated dependencies [[`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88)]:
  - @cherrystudio/agent-runtime@0.3.2

## 0.3.2

### Patch Changes

- [#30531](https://github.com/CherryHQ/cherry-studio/pull/30531) [`3e1f8bf`](https://github.com/CherryHQ/cherry-studio/commit/3e1f8bf9420b7ef3c3529da5428d719d8f93ba23) Thanks [@tommyzhang100504](https://github.com/tommyzhang100504)! - Keep the model-facing permission-denied message on denied Claude tool calls so denied cards show the auto-mode classifier rejection wording instead of a user-decline message.
- Updated dependencies [[`64824d0`](https://github.com/CherryHQ/cherry-studio/commit/64824d0a7dc6f018936bddb0e67c54bc7385b088), [`6c07f73`](https://github.com/CherryHQ/cherry-studio/commit/6c07f7382530547222db07b4d3be6f2866fecfbe), [`0f76336`](https://github.com/CherryHQ/cherry-studio/commit/0f76336e5873ed3f32169ef505e0fd01278fcb42)]:
  - @cherrystudio/agent-runtime@0.3.1

## 0.3.1

### Patch Changes

- [#30044](https://github.com/CherryHQ/cherry-studio/pull/30044) [`a930ed7`](https://github.com/CherryHQ/cherry-studio/commit/a930ed7fb9ebd94b6768396b7d2a7d3629e55f86) Thanks [@1lck](https://github.com/1lck)! - Ignore inherited property names when resolving context usage category IDs.

## 0.3.0

### Minor Changes

- [#29863](https://github.com/CherryHQ/cherry-studio/pull/29863) [`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35) Thanks [@DeJeune](https://github.com/DeJeune)! - Unify `AgentRuntime` open/create generics and add measured `RuntimeCapabilities` (`refusedOptions`, `resumeSemantics`, `mcpTransports`, `mcpToolsListChanged`) across runtime packages. Unify `AcpThreadHandle`, support call-site `open(thread, configuration?)` with `session/resume` negotiation and `fresh-process-required` guards, add `createPiRuntime()`, remove redundant `startPiSession`, and declare verified capabilities on tested ACP CLI presets.

### Patch Changes

- Updated dependencies [[`06f1ede`](https://github.com/CherryHQ/cherry-studio/commit/06f1ede0aef02702cc3b5be204fd6fa54129fb35)]:
  - @cherrystudio/agent-runtime@0.3.0

## 0.2.0

### Minor Changes

- [#29785](https://github.com/CherryHQ/cherry-studio/pull/29785) [`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4) Thanks [@DeJeune](https://github.com/DeJeune)! - Adopt existing harness resources with lifecycle leases. Add opt-in Codex App Server sharing with thread-specific event and approval routing. Preserve isolated launch defaults.

- [#29669](https://github.com/CherryHQ/cherry-studio/pull/29669) [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac) Thanks [@DeJeune](https://github.com/DeJeune)! - Provide a shared Node process launcher with optional host overrides. Use a host-installed Claude CLI without pulling platform binaries and add a native Pi RPC adapter with HTTP MCP tools.

### Patch Changes

- Updated dependencies [[`b991352`](https://github.com/CherryHQ/cherry-studio/commit/b991352064e2ac52193baea914a787cb0d3bb5c4), [`44a1b19`](https://github.com/CherryHQ/cherry-studio/commit/44a1b1907d9d85501851137529092409a923d7ac), [`422c06c`](https://github.com/CherryHQ/cherry-studio/commit/422c06c95c10e49c9b47d0be9706be3946fe1b8a)]:
  - @cherrystudio/agent-runtime@0.2.0

## 0.1.3

### Patch Changes

- [#29787](https://github.com/CherryHQ/cherry-studio/pull/29787) [`de09b40`](https://github.com/CherryHQ/cherry-studio/commit/de09b404e086efd2d424535d542098ded85dab75) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve creation and overwrite evidence from Claude Code and ACP harnesses so clients can show verified line counts for file writes. Locate ACP edits using recorded file snapshots when the harness supplies no coordinates.
- Updated dependencies [[`de09b40`](https://github.com/CherryHQ/cherry-studio/commit/de09b404e086efd2d424535d542098ded85dab75)]:
  - @cherrystudio/agent-runtime@0.1.2

## 0.1.2

### Patch Changes

- [#29762](https://github.com/CherryHQ/cherry-studio/pull/29762) [`9d12e2d`](https://github.com/CherryHQ/cherry-studio/commit/9d12e2d5e68bf0bb1645aeec42a5f5fd2f384937) Thanks [@1lck](https://github.com/1lck)! - Add declarative `CliSelfUpgrade` support and native self-upgrade declarations for Claude Code and OpenCode.
- Updated dependencies [[`fef3a47`](https://github.com/CherryHQ/cherry-studio/commit/fef3a47042df4e487993dff2cfe3ba532868333c), [`9d12e2d`](https://github.com/CherryHQ/cherry-studio/commit/9d12e2d5e68bf0bb1645aeec42a5f5fd2f384937)]:
  - @cherrystudio/agent-runtime@0.1.1

## 0.1.1

### Patch Changes

- [#29655](https://github.com/CherryHQ/cherry-studio/pull/29655) [`3490047`](https://github.com/CherryHQ/cherry-studio/commit/34900472d5b30548160f4144ce9e1eecff4aefd2) Thanks [@SiinXu](https://github.com/SiinXu)! - Upgrade `@anthropic-ai/claude-agent-sdk` from 0.3.350 to 0.3.355.

## 0.1.0

### Minor Changes

- [#29635](https://github.com/CherryHQ/cherry-studio/pull/29635) [`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc) Thanks [@DeJeune](https://github.com/DeJeune)! - Initial public release of the Cherry Studio agent runtime contracts and adapters.

### Patch Changes

- Updated dependencies [[`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc)]:
  - @cherrystudio/agent-runtime@0.1.0
