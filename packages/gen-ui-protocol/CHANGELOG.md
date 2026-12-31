# @cherrystudio/gen-ui-protocol

## 0.7.0

### Minor Changes

- [#31325](https://github.com/CherryHQ/cherry-studio/pull/31325) [`e721bbb`](https://github.com/CherryHQ/cherry-studio/commit/e721bbb0cdbea9d4bec692c190f040cc9a59e584) Thanks [@DeJeune](https://github.com/DeJeune)! - Use controlled fields and read the current form values with `useViewForm` in a plugin Worker. Allow an individually labeled checkbox beside an independent control. Embedded renderers can keep a form's original layout without adding a card.

- [#31338](https://github.com/CherryHQ/cherry-studio/pull/31338) [`b717ab4`](https://github.com/CherryHQ/cherry-studio/commit/b717ab4f301eb159f8e15a0ccd38db23ed9375d8) Thanks [@DeJeune](https://github.com/DeJeune)! - Bind embedded commands and native actions to the visible slot without requiring a panel. Allow a Menu to show a compact ellipsis trigger while keeping its label available to screen readers.

## 0.6.0

### Minor Changes

- [#31115](https://github.com/CherryHQ/cherry-studio/pull/31115) [`4bdeb58`](https://github.com/CherryHQ/cherry-studio/commit/4bdeb5856f1372151fe7054af24d4eff9f4fd4a4) Thanks [@DeJeune](https://github.com/DeJeune)! - Accept local icon symbols with a portable fallback and expose the symbol schema for plugin authors.

- [#31231](https://github.com/CherryHQ/cherry-studio/pull/31231) [`b9cbe08`](https://github.com/CherryHQ/cherry-studio/commit/b9cbe086c41c390a92de2139fc8bf21d5c87ae18) Thanks [@DeJeune](https://github.com/DeJeune)! - Compose passive layouts inside buttons, wrap long text and add bounded scrolling, popovers and action menus to GenUI documents.

## 0.5.0

### Minor Changes

- [#30392](https://github.com/CherryHQ/cherry-studio/pull/30392) [`0740e27`](https://github.com/CherryHQ/cherry-studio/commit/0740e2795585145f317a44e9256a0f352cdf6a6e) Thanks [@DeJeune](https://github.com/DeJeune)! - Compose rich list items, buttons and table rows with child references. Preview long lists and expand them locally. Add local filtering, typed sorting, column sizing and host-bound buttons while retaining scalar collections and chat messages.

### Patch Changes

- [#30702](https://github.com/CherryHQ/cherry-studio/pull/30702) [`d96ab35`](https://github.com/CherryHQ/cherry-studio/commit/d96ab35796fd2073595811527904776d53281379) Thanks [@1lck](https://github.com/1lck)! - Preserve Unicode surrogate pairs when truncating fallback text.

- [#30825](https://github.com/CherryHQ/cherry-studio/pull/30825) [`7aaf2c2`](https://github.com/CherryHQ/cherry-studio/commit/7aaf2c2e78ac0e8c57a57149187e3004ecbc697e) Thanks [@1lck](https://github.com/1lck)! - Escape image alternative text when Markdown output does not embed the image.

## 0.4.0

### Minor Changes

- [#27692](https://github.com/CherryHQ/cherry-studio/pull/27692) [`99a738a`](https://github.com/CherryHQ/cherry-studio/commit/99a738aa5f4a1011d34ffab6cfd64eb9d58b9413) Thanks [@kovsu](https://github.com/kovsu)! - Reshape the package into four entries. `readGenUi` reads `render_ui` tool arguments as text or a stored input, complete or still arriving, into a document whose Image nodes carry their source, Image and Chart nodes their pending state, Grid nodes the children still to come and Metric nodes their tone; every other node keeps the props the model wrote. `resolveGenUiForm` gives each field's value and each Button's state; a Button now only waits for the required fields its message references, and never sends a blank message. `genUiToMarkdown` writes the UI as Markdown. `collectGenUiIssues` and `formatGenUiIssue` stay the check, and `repairGenUiInput` stays for tool adapters. Breaking: `buildGenUiView`, `findGenUiIssues`, `composeGenUiMessage`, `formatGenUiFieldValue`, `genUiPlaceholders`, `isGenUiField`, `genUiImageSource`, `genUiMetricTone`, `genUiElementSchema` and `GEN_UI_FIELD_TYPES`, and the types `GenUiView`, `GenUiElement` and `GenUiField`, are no longer exported; use `GenUiDocument`, `GenUiNode` and `GenUiFieldNode`.

## 0.3.0

### Minor Changes

- [#29007](https://github.com/CherryHQ/cherry-studio/pull/29007) [`85fd164`](https://github.com/CherryHQ/cherry-studio/commit/85fd164f22716a5af22effde392238308594b7c5) Thanks [@EurFelux](https://github.com/EurFelux)! - `buildGenUiView` takes `{ streaming: true }` to hold back half-written short components and count the Grid children still to come. Style tokens now come before content in every component, so a streaming element keeps its look.

### Patch Changes

- [#29000](https://github.com/CherryHQ/cherry-studio/pull/29000) [`cabac58`](https://github.com/CherryHQ/cherry-studio/commit/cabac589fecf5ff9e2f9bee631e9c4b180d6c475) Thanks [@EurFelux](https://github.com/EurFelux)! - The Table and List descriptions no longer send a table or list on its own to Markdown. The app's prompt now leaves that choice to the model.

- [#29171](https://github.com/CherryHQ/cherry-studio/pull/29171) [`f900a5a`](https://github.com/CherryHQ/cherry-studio/commit/f900a5ae2d74588744705d9e57610451fdfd0306) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Reserve space for streaming charts and images as soon as their dimensions are known, before chart data or image URLs arrive.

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
