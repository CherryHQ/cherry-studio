# @cherrystudio/agent-runtime-openclaw-acp

## 0.1.3

### Patch Changes

- [#29787](https://github.com/CherryHQ/cherry-studio/pull/29787) [`de09b40`](https://github.com/CherryHQ/cherry-studio/commit/de09b404e086efd2d424535d542098ded85dab75) Thanks [@DeJeune](https://github.com/DeJeune)! - Preserve creation and overwrite evidence from Claude Code and ACP harnesses so clients can show verified line counts for file writes. Locate ACP edits using recorded file snapshots when the harness supplies no coordinates.
- Updated dependencies [[`de09b40`](https://github.com/CherryHQ/cherry-studio/commit/de09b404e086efd2d424535d542098ded85dab75)]:
  - @cherrystudio/agent-runtime-acp@0.1.2

## 0.1.2

### Patch Changes

- Updated dependencies []:
  - @cherrystudio/agent-runtime-acp@0.1.1

## 0.1.1

### Patch Changes

- [#29660](https://github.com/CherryHQ/cherry-studio/pull/29660) [`5db7b71`](https://github.com/CherryHQ/cherry-studio/commit/5db7b71da61d8dcb4b2a78172cf75741446445f3) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Allow `attachOpenClawGateway` to omit `OPENCLAW_GATEWAY_URL` (clearing any inherited value) and optionally forward a private gateway `configPath` when credentials come from `OPENCLAW_CONFIG_PATH`.

## 0.1.0

### Minor Changes

- [#29635](https://github.com/CherryHQ/cherry-studio/pull/29635) [`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc) Thanks [@DeJeune](https://github.com/DeJeune)! - Initial public release of the Cherry Studio agent runtime contracts and adapters.

### Patch Changes

- Updated dependencies [[`48403a5`](https://github.com/CherryHQ/cherry-studio/commit/48403a556999e7eed59dc37d2b661039247f91cc)]:
  - @cherrystudio/agent-runtime-acp@0.1.0
