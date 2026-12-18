# @cherrystudio/gen-ui-protocol

## 0.2.1

### Patch Changes

- [#28405](https://github.com/CherryHQ/cherry-studio/pull/28405) [`385f30f`](https://github.com/CherryHQ/cherry-studio/commit/385f30fc2f405f7e12f57d43c97f9803033bf13e) Thanks [@ZKunZhang](https://github.com/ZKunZhang)! - Repair JSON-encoded UI element arrays with strict validation and render encoded stored inputs without rewriting them.

## 0.2.0

### Minor Changes

- [#27581](https://github.com/CherryHQ/cherry-studio/pull/27581) [`aa9d41d`](https://github.com/CherryHQ/cherry-studio/commit/aa9d41db90ee1ca6c753884895d9544d9c388ec5) Thanks [@EurFelux](https://github.com/EurFelux)! - Add the `Image` component, which shows a picture from an http(s) URL or a local file path, and `genUiImageSource`, which tells the two apart and refuses any other source. `buildGenUiView` now returns `last`, the element written last, so a reader can wait for a complete address while the input streams.

- [#27837](https://github.com/CherryHQ/cherry-studio/pull/27837) [`914aeff`](https://github.com/CherryHQ/cherry-studio/commit/914aeffcbc1b60b78a75177ecded451ca5cb3fda) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Add `collectGenUiIssues` and the `GenUiIssue` type so readers can localize structural errors and flag unsupported local images. `formatGenUiIssue` returns the English feedback for the model.

### Patch Changes

- [#27436](https://github.com/CherryHQ/cherry-studio/pull/27436) [`5236f23`](https://github.com/CherryHQ/cherry-studio/commit/5236f233492c5257f1227e4f91aac6100200fdcc) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Return `undefined` for Button messages that reference a field missing from the rendered form.

## 0.1.1

### Patch Changes

- [#27182](https://github.com/CherryHQ/cherry-studio/pull/27182) [`08ec9f9`](https://github.com/CherryHQ/cherry-studio/commit/08ec9f918427a0b90f72cfffbfb7d4040f923a40) Thanks [@1lck](https://github.com/1lck)! - Prune dropped non-Tab child subtrees from `buildGenUiView()` so unrendered elements and fields do not remain in `view.elements` or `view.fields`.

## 0.1.0

### Minor Changes

- [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601) [`347a75e`](https://github.com/CherryHQ/cherry-studio/commit/347a75eb5ecd2560f369bb2731abd798cb316e88) Thanks [@EurFelux](https://github.com/EurFelux)! - Add the generative UI protocol shared by Desktop and Mobile: the `render_ui` component catalog, the strict tool input schema, lenient reading of stored input, structural checks, platform-neutral rendering logic and stored-format fixtures.
