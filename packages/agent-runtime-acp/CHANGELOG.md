# @cherrystudio/agent-runtime-acp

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
