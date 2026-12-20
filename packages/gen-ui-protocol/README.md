# Generative UI protocol

The contract for UI that a model draws with the `render_ui` tool, shared by Desktop and Mobile.
A conversation stores the tool input exactly as the model sent it, and every reader renders it
through this package. It depends on Zod only and carries no React or renderer code.

Published as `@cherrystudio/gen-ui-protocol` through the repository's Changesets release workflow.
Run `pnpm --filter @cherrystudio/gen-ui-protocol test`, `typecheck` and `build`. External consumers
enter through the package exports.

## Contents

- `genUiCatalog` defines every component: its group, whether it holds children, its description and
  its props. Props expose design tokens only. `.default()` marks a token's default value.
- `genUiInputSchema` is the strict tool input schema. It admits only the current catalog and leaves
  defaults out, so a stored input is exactly what the model sent.
- `repairGenUiInput` decodes a JSON-encoded `elements` array once, returning a repaired input only if
  it satisfies the strict write schema. Tool adapters use it before validation.
- `findGenUiIssues` reports what the schema cannot express: duplicate element IDs or field names,
  missing children, an element listed as a child twice or nested inside itself, misplaced Tabs and
  Tab elements, Button placeholders that name no field, field defaults outside their options, Chart
  series without exactly one value per category, pie Charts with more than one series or a negative
  value, and Images whose source no reader loads.
- `collectGenUiIssues` returns the same problems as ordered `GenUiIssue` records for localization.
  Pass `{ localImages: false }` to append unsupported file paths. `formatGenUiIssue` turns each
  record into an English sentence for the model.
- `buildGenUiView` decodes a JSON-encoded `elements` array and reads stored or still-streaming input
  leniently without changing the original. Its `last` names the element written last. Pass
  `{ streaming: true }` while input streams: a Metric, Progress, Badge, Button or Icon then appears only
  once it is complete, and the view stays `undefined` until something other than a Stack can render. Show a
  placeholder for an Image or Chart while it is `last`. For each streaming Grid, `gridSlots` lists rendered
  child IDs in declaration order and marks each missing child with `null`. Place skeletons in those gaps
  through the last started row, or in the first row if all cells are empty. `waiting` counts all gaps.
- `genUiImageSource` tells an Image's http(s) URL from a file path, and refuses other schemes and network
  paths. A reader shows the `alt` for a source it refuses or cannot load, such as a file on another device.
- `composeGenUiMessage`, `formatGenUiFieldValue` and `isGenUiField` implement Button messages.
  When a message references a field absent from the rendered field map, `composeGenUiMessage` returns `undefined`.
- `genUiMetricTone` picks the color of a Metric's change: its own tone, otherwise green for up and red
  for down.
- `GEN_UI_ICON_NAMES` lists the icon names, which describe meaning. `GEN_UI_LUCIDE_ICONS` maps each to the
  Lucide icon Desktop and Mobile draw it with. Icons are decorative: readers hide them from screen
  readers, and the model says in text anything an icon means.
- `isGenUiToolName` recognizes the tool by its wire name in Assistant topics and Agent sessions.

## Compatibility

Every shipped component, prop and token value stays readable forever, because conversations keep
old inputs and installed apps cannot all update together.

- The catalog grows only by addition. A new prop is optional and its default reproduces the old
  behavior. An incompatible change needs a new component name. There is no version field.
- Within a component, tokens come before content. Models mostly write props in catalog order, and a token
  that arrives after its text restyles what the user is already reading. Stored inputs keep their own order.
- Reading is lenient. Unknown props are ignored; an unknown or invalid optional value falls back to
  its default; invalid array items and record entries are skipped. An element this reader cannot
  render gives way to its children, and one without children is skipped. A Button without a message
  this reader understands still renders, disabled.
- `fixtures/` holds complete inputs in the stored format. Tests require every fixture element to
  render as written and every component and token value to appear in some fixture. Never edit a
  fixture to fit a schema change. Mobile tests against the same files, exported as
  `@cherrystudio/gen-ui-protocol/fixtures/<name>.json`.
