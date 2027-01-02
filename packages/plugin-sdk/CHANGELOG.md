# @cherrystudio/plugin-sdk

## 0.4.1

### Patch Changes

- [#31663](https://github.com/CherryHQ/cherry-studio/pull/31663) [`9ccce17`](https://github.com/CherryHQ/cherry-studio/commit/9ccce17d5c4bdd6da068ac340de59aa681a78057) Thanks [@DeJeune](https://github.com/DeJeune)! - Make `SurfacePageAction` command `preview` optional to match gesture-gated isolated page action execution without a host confirmation bar.

## 0.4.0

### Minor Changes

- [#31560](https://github.com/CherryHQ/cherry-studio/pull/31560) [`51ce341`](https://github.com/CherryHQ/cherry-studio/commit/51ce341b372ff4d31f0571f5104ab8e5262fde66) Thanks [@DeJeune](https://github.com/DeJeune)! - Allow plugins to bind a session badge to open the panel's summary view via `badge.opensSummary` when the host advertises `reader.supportsBadgeSummary`.

## 0.3.0

### Minor Changes

- [#31405](https://github.com/CherryHQ/cherry-studio/pull/31405) [`47c4b8e`](https://github.com/CherryHQ/cherry-studio/commit/47c4b8ee1abcf5d4dc393973470c61d909aa21f4) Thanks [@DeJeune](https://github.com/DeJeune)! - Allow plugins to add a status icon and a page action to session badges when the host advertises `supportsBadgeAction`, and project an optional panel tab label and icon on page actions via `SurfaceAction.tab`.

## 0.2.0

### Minor Changes

- [#31325](https://github.com/CherryHQ/cherry-studio/pull/31325) [`e721bbb`](https://github.com/CherryHQ/cherry-studio/commit/e721bbb0cdbea9d4bec692c190f040cc9a59e584) Thanks [@DeJeune](https://github.com/DeJeune)! - Use controlled fields and read the current form values with `useViewForm` in a plugin Worker. Allow an individually labeled checkbox beside an independent control. Embedded renderers can keep a form's original layout without adding a card.

- [#31338](https://github.com/CherryHQ/cherry-studio/pull/31338) [`b717ab4`](https://github.com/CherryHQ/cherry-studio/commit/b717ab4f301eb159f8e15a0ccd38db23ed9375d8) Thanks [@DeJeune](https://github.com/DeJeune)! - Bind embedded commands and native actions to the visible slot without requiring a panel. Allow a Menu to show a compact ellipsis trigger while keeping its label available to screen readers.

- [#31379](https://github.com/CherryHQ/cherry-studio/pull/31379) [`4dfee0e`](https://github.com/CherryHQ/cherry-studio/commit/4dfee0edce152c5917d9213083bdda48c2050de5) Thanks [@DeJeune](https://github.com/DeJeune)! - Let plugins attach a hint to a single action in an embedded summary. Replace the per-file commit selection contract with a review of all working changes.

- [#31342](https://github.com/CherryHQ/cherry-studio/pull/31342) [`8c38bc9`](https://github.com/CherryHQ/cherry-studio/commit/8c38bc9484b90c57cf2d5b577df7da330ee1de12) Thanks [@DeJeune](https://github.com/DeJeune)! - Let approved plugin Servers request text from the default or quick model and images from the painting model. The host handles credentials and checks the two grants separately.

### Patch Changes

- Updated dependencies [[`e721bbb`](https://github.com/CherryHQ/cherry-studio/commit/e721bbb0cdbea9d4bec692c190f040cc9a59e584), [`b717ab4`](https://github.com/CherryHQ/cherry-studio/commit/b717ab4f301eb159f8e15a0ccd38db23ed9375d8)]:
  - @cherrystudio/gen-ui-protocol@0.7.0

## 0.1.0

### Minor Changes

- [#31329](https://github.com/CherryHQ/cherry-studio/pull/31329) [`dba5572`](https://github.com/CherryHQ/cherry-studio/commit/dba5572f8b6cfeabb51752b2e2210900ae4445bf) Thanks [@DeJeune](https://github.com/DeJeune)! - Ship the Server, GenUI Worker and WebView APIs as JavaScript and declarations that resolve outside the Cherry Studio workspace.
