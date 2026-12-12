# @cherrystudio/gen-ui-protocol

## 0.1.1

### Patch Changes

- [#27182](https://github.com/CherryHQ/cherry-studio/pull/27182) [`08ec9f9`](https://github.com/CherryHQ/cherry-studio/commit/08ec9f918427a0b90f72cfffbfb7d4040f923a40) Thanks [@1lck](https://github.com/1lck)! - Prune dropped non-Tab child subtrees from `buildGenUiView()` so unrendered elements and fields do not remain in `view.elements` or `view.fields`.

## 0.1.0

### Minor Changes

- [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601) [`347a75e`](https://github.com/CherryHQ/cherry-studio/commit/347a75eb5ecd2560f369bb2731abd798cb316e88) Thanks [@EurFelux](https://github.com/EurFelux)! - Add the generative UI protocol shared by Desktop and Mobile: the `render_ui` component catalog, the strict tool input schema, lenient reading of stored input, structural checks, platform-neutral rendering logic and stored-format fixtures.
