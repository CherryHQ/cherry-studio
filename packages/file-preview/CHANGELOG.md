# @cherrystudio/file-preview

## Unreleased

### Patch Changes

- Change the package license from AGPL-3.0-only to MIT.

## 0.6.1

### Patch Changes

- [#30809](https://github.com/CherryHQ/cherry-studio/pull/30809) [`2f368d5`](https://github.com/CherryHQ/cherry-studio/commit/2f368d52ccfc4507f2d8bd0966d5b9001a04dbc1) Thanks [@SiinXu](https://github.com/SiinXu)! - Keep an overflowing header toolbar scrollable from its first control, and let hosts pass a `className` to `FilePreviewToolbarPortalHost` to size the toolbar slot.

## 0.6.0

### Minor Changes

- [#30238](https://github.com/CherryHQ/cherry-studio/pull/30238) [`9805941`](https://github.com/CherryHQ/cherry-studio/commit/9805941890601e82cf345669cadd18f7ae40aa5a) Thanks [@DeJeune](https://github.com/DeJeune)! - Add an "Open Dialog" fullscreen preview action (`ImagePreviewDialog`) to image file previews, with localized toolbar labels and host dialog-portal forwarding.

## 0.5.12

### Patch Changes

- [#30105](https://github.com/CherryHQ/cherry-studio/pull/30105) [`50fa1ba`](https://github.com/CherryHQ/cherry-studio/commit/50fa1ba0ff38a78da4aaecd4cb1e0beb088062ab) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Preserve cell values, formatting, rich-text labels, and formula results when previewing XLSX spreadsheets with hyperlinks.

## 0.5.11

### Patch Changes

- [#30003](https://github.com/CherryHQ/cherry-studio/pull/30003) [`a92f466`](https://github.com/CherryHQ/cherry-studio/commit/a92f4664dc53cfc09ee1fce23b6661a5e2d90663) Thanks [@DeJeune](https://github.com/DeJeune)! - Keep image previews locked to the preview viewport height so large raster and SVG images remain centered instead of expanding the scroll container vertically.

## 0.5.10

### Patch Changes

- [#28469](https://github.com/CherryHQ/cherry-studio/pull/28469) [`7900912`](https://github.com/CherryHQ/cherry-studio/commit/79009127da83db028f61ea22b7961dee664c87eb) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Fit SVG image previews to the viewport when rendered through blob URLs.

## 0.5.9

### Patch Changes

- [#25995](https://github.com/CherryHQ/cherry-studio/pull/25995) [`01d46a2`](https://github.com/CherryHQ/cherry-studio/commit/01d46a2ff39ecea55f3ddc9c7a86c72789df8dc1) Thanks [@ZKunZhang](https://github.com/ZKunZhang)! - Hide the page count and navigation in continuous DOCX previews that have no explicit page breaks.

- [#27215](https://github.com/CherryHQ/cherry-studio/pull/27215) [`e97e37f`](https://github.com/CherryHQ/cherry-studio/commit/e97e37f6938491bcaccfc0f491d1cd2d029ee29a) Thanks [@kangfenmao](https://github.com/kangfenmao)! - Keep the close button centered in the PDF outline header and reserve space for it when the title is long.

## 0.5.8

### Patch Changes

- [#26677](https://github.com/CherryHQ/cherry-studio/pull/26677) [`daef90b`](https://github.com/CherryHQ/cherry-studio/commit/daef90b5000e72d8887946a024f4184cc5260b61) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Use equivalent system font families when legacy Chinese DOCX fonts need a fallback.

## 0.5.7

### Patch Changes

- [#26399](https://github.com/CherryHQ/cherry-studio/pull/26399) [`9a1031e`](https://github.com/CherryHQ/cherry-studio/commit/9a1031e55bb1006c4e56536cc472e3d699e3b43b) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Preserve Excel errors when spreadsheet formulas reference other cells, so functions such as IFERROR return the correct fallback.

## 0.5.6

### Patch Changes

- [#26384](https://github.com/CherryHQ/cherry-studio/pull/26384) [`4536429`](https://github.com/CherryHQ/cherry-studio/commit/45364298ec1cbe31a93c7109eed4213f9933bb7a) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Fix stray punctuation and garbled hyperlink labels when previewing Word RTF documents.

## 0.5.5

### Patch Changes

- [#26143](https://github.com/CherryHQ/cherry-studio/pull/26143) [`0a988f9`](https://github.com/CherryHQ/cherry-studio/commit/0a988f925ce19e0376645f8e20811b1317a2d5ad) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Display cached formula results of zero and false in XLSX previews.

## 0.5.4

### Patch Changes

- [#26054](https://github.com/CherryHQ/cherry-studio/pull/26054) [`8fba99d`](https://github.com/CherryHQ/cherry-studio/commit/8fba99d980e52401ec67381cc4c30a011e98338c) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Fix elapsed hours, minutes, and seconds in spreadsheet previews for workbooks using either the 1900 or 1904 date system.

## 0.5.3

### Patch Changes

- [#25735](https://github.com/CherryHQ/cherry-studio/pull/25735) [`02a4f18`](https://github.com/CherryHQ/cherry-studio/commit/02a4f18878249a77f58cc48c44342957750100a0) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Resolve worksheet names case-insensitively in XLSX formulas and preserve formula text when a referenced formula cannot be evaluated.

## 0.5.2

### Patch Changes

- [#25166](https://github.com/CherryHQ/cherry-studio/pull/25166) [`2335254`](https://github.com/CherryHQ/cherry-studio/commit/2335254bf59c5f34a611511238640b2351b90d43) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Bump fast-xml-parser to 5.12.1 for security fixes (Dependabot alerts 689, 687, 677, 678, 679).

## 0.5.1

### Patch Changes

- [#24857](https://github.com/CherryHQ/cherry-studio/pull/24857) [`ccafcca`](https://github.com/CherryHQ/cherry-studio/commit/ccafcca3ac5e69cf1d217137f3fc5718f71adc1d) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Korean translations for document preview controls and messages.

## 0.5.0

### Minor Changes

- [#24796](https://github.com/CherryHQ/cherry-studio/pull/24796) [`067925b`](https://github.com/CherryHQ/cherry-studio/commit/067925b72a369ab590da79afc73aa2a2dbd6cbbd) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Add a PPTD slide preview plugin that renders text, shapes, lines, images, icons, tables and charts, with thumbnails, a source/preview toggle and refresh.

## 0.4.0

### Minor Changes

- [#24494](https://github.com/CherryHQ/cherry-studio/pull/24494) [`2130f5e`](https://github.com/CherryHQ/cherry-studio/commit/2130f5ebe23c7d668d49e549200fd147d4f7d580) Thanks [@markiceman](https://github.com/markiceman)! - Add Czech (cs-CZ) translations.

## 0.3.0

### Minor Changes

- [#24255](https://github.com/CherryHQ/cherry-studio/pull/24255) [`90552d6`](https://github.com/CherryHQ/cherry-studio/commit/90552d6e3429725b9df57b5357c7ba18ee0fc2cf) Thanks [@walec51](https://github.com/walec51)! - Add Polish (pl-PL) translations.

## 0.2.7

### Patch Changes

- [#24234](https://github.com/CherryHQ/cherry-studio/pull/24234) [`2e65759`](https://github.com/CherryHQ/cherry-studio/commit/2e6575901a59e6edb5748a2df18713f48635f658) Thanks [@DeJeune](https://github.com/DeJeune)! - Standardize public libraries on MIT and include package-local license files.

## 0.2.6

### Patch Changes

- [#24226](https://github.com/CherryHQ/cherry-studio/pull/24226) [`c6a70f5`](https://github.com/CherryHQ/cherry-studio/commit/c6a70f5325f7f4784da0bc691c43a5ad087aaf29) Thanks [@DeJeune](https://github.com/DeJeune)! - Keep preview scroll boundaries unpadded and reserve bottom clearance after long content while preserving full-height internally scrolling previews.

## 0.2.5

### Patch Changes

- [#23122](https://github.com/CherryHQ/cherry-studio/pull/23122) [`11be419`](https://github.com/CherryHQ/cherry-studio/commit/11be419b8bc15f8180501695858a25b486fbd033) Thanks [@angri450](https://github.com/angri450)! - Fit DOCX previews to the pane width, allow them to scale up to 200%, and remove the grey mat around pages.

## 0.2.4

### Patch Changes

- [#23515](https://github.com/CherryHQ/cherry-studio/pull/23515) [`5dabea2`](https://github.com/CherryHQ/cherry-studio/commit/5dabea2c85f467b52d87946b1486c6c1a8de260c) Thanks [@DeJeune](https://github.com/DeJeune)! - Use overlay scrollbars in document previews and PDF outlines so native scrollbar gutters do not reduce content width.

## 0.2.3

### Patch Changes

- [#22548](https://github.com/CherryHQ/cherry-studio/pull/22548) [`a48cb07`](https://github.com/CherryHQ/cherry-studio/commit/a48cb075dda8053226081617308a157c4be4039e) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Enable native text selection and copying in DOCX previews while preserving paragraph references during text dragging.

## 0.2.2

### Patch Changes

- [#22348](https://github.com/CherryHQ/cherry-studio/pull/22348) [`909214f`](https://github.com/CherryHQ/cherry-studio/commit/909214f68dd50bc04f1687c5ffc8845d4aac4fc4) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Add Italian translations for file-preview controls and messages.

## 0.2.1

### Patch Changes

- [#20897](https://github.com/CherryHQ/cherry-studio/pull/20897) [`9e64ff8`](https://github.com/CherryHQ/cherry-studio/commit/9e64ff899b6ec4cb5b6a765baa0ba42fb325596e) Thanks [@ousugo](https://github.com/ousugo)! - Preserve valid reading state when refreshing the same document, while replacing its source session and rejecting obsolete selection and failure callbacks.

## 0.2.0

### Minor Changes

- [#22376](https://github.com/CherryHQ/cherry-studio/pull/22376) [`3d75b7a`](https://github.com/CherryHQ/cherry-studio/commit/3d75b7a0ac6078f0821ebba7ce88a6af8835665f) Thanks [@DeJeune](https://github.com/DeJeune)! - Add read-only RTF previews with formatted text, Unicode and legacy code pages, embedded images, safe links, and a 10 MiB source limit.

## 0.1.3

### Patch Changes

- [#22031](https://github.com/CherryHQ/cherry-studio/pull/22031) [`0041d52`](https://github.com/CherryHQ/cherry-studio/commit/0041d522ff6856036ef008255c451d3291e4ac7d) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - DOCX preview now honours the OOXML default lineRule (auto) when w:spacing omits it.

## 0.1.2

### Patch Changes

- [#19894](https://github.com/CherryHQ/cherry-studio/pull/19894) [`ff3a9c6`](https://github.com/CherryHQ/cherry-studio/commit/ff3a9c6beabd1e9613e0a6f77e217207578d409b) Thanks [@SiinXu](https://github.com/SiinXu)! - Show a PowerPoint-specific fallback when a PPTX archive exceeds the previewer's ZIP safety limits. This is separate from files whose compressed source is larger than 25 MiB, and it reuses the existing external-open action.

## 0.1.1

### Patch Changes

- [#21534](https://github.com/CherryHQ/cherry-studio/pull/21534) [`3d389c5`](https://github.com/CherryHQ/cherry-studio/commit/3d389c5dfaa2fe68773cb6aed9f925f2263dce33) Thanks [@SiinXu](https://github.com/SiinXu)! - Keep SVG file previews sharp when zooming without changing their initial size.

## 0.1.0

### Minor Changes

- [#21407](https://github.com/CherryHQ/cherry-studio/pull/21407) [`555f219`](https://github.com/CherryHQ/cherry-studio/commit/555f219cea1531d0a40f72c4bdc405dec86bddf6) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Publish the portable React document preview package for PDF, DOCX, PPTX, XLSX and images.
  The package includes rendering controls, scoped styles, workers, PDF resources and
  translations, with host-provided document access and selection/error callbacks.
  Consumers can import the `core`, `react`, `styles.css` and `assets/*` entry points
  without depending on the Cherry Studio workspace or applying dependency patches.
