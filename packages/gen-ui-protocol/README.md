# Generative UI protocol

The contract for generative UI, shared by Desktop and Mobile. A model writes a UI as `{ "elements": [...] }`,
today as the `render_ui` tool input; a conversation stores it exactly as written, and every reader renders it
through this package. It depends on Zod and partial-json and carries no React or renderer code.

Published as `@cherrystudio/gen-ui-protocol` through the repository's Changesets release workflow.
Run `pnpm --filter @cherrystudio/gen-ui-protocol test`, `typecheck` and `build`. External consumers
enter through the package exports.

## Interface

- `readGenUi(source, { complete })` reads a UI leniently into the document every reader renders. The source
  is the tool arguments as text or a stored input; text that is not complete is read as far as it has arrived,
  and complete text that does not parse reads as nothing. The document has a root, nodes by ID with defaults
  filled in, and the form fields. An Image carries its source kind (URL, file, or absent when no reader may
  load it) and whether it waits for a complete address, and a Metric carries the tone of its change. Every
  other node keeps the props the model wrote; a reader converts them further only for its own renderer.
- `resolveGenUiForm(document, values)` turns the values a user entered into each field's shown value and each
  Button's state: the message a click sends, or none while a required field the message references is empty
  or the filled message is blank. A message that references a field the form lacks can never send.
- `genUiToMarkdown(document)` writes the UI as Markdown for wherever it cannot be drawn. Display values
  become text, tables and quotes; fields, Buttons, Icons and Dividers are left out.
- `collectGenUiIssues(input, { localImages })` takes an input the strict schema has accepted and returns, as
  ordered `GenUiIssue` records, what the schema cannot express: duplicate element IDs or field names, missing
  children, an element listed as a child twice or nested inside itself, misplaced Tabs and Tab elements, Button
  placeholders that name no field, field defaults outside their options, Chart series without exactly one value
  per category, pie Charts with more than one series or a negative value, and Images whose source no reader
  loads. Pass `{ localImages: false }` to also report image files a conversation cannot show.
  `formatGenUiIssue` turns each record into an English sentence for the model; a renderer localizes the records
  itself.
- `genUiCatalog` defines every component: its group, whether it holds children, its description and its props.
  Props expose design tokens only. `.default()` marks a token's default value. `GEN_UI_ICON_NAMES` lists the icon
  names, which describe meaning. `GEN_UI_LUCIDE_ICONS` maps each to the Lucide icon Desktop and Mobile draw it
  with today, for reference; documents keep the meaning-based name.
- `genUiInputSchema` is the strict `render_ui` tool input schema. It admits only the current catalog and leaves
  defaults out, so a stored input is exactly what the model sent.
- `isGenUiToolName` recognizes the tool by its wire name in Assistant topics and Agent sessions.

Icons are decorative: readers hide them from screen readers, and the model says in text anything an icon means.

## Compatibility

Every shipped component, prop and token value stays readable forever, because conversations keep
old inputs and installed apps cannot all update together.

- The catalog grows only by addition. A new prop is optional and its default reproduces the old
  behavior. An incompatible change needs a new component name. There is no version field.
- Reading is lenient. Unknown props are ignored; an unknown or invalid optional value falls back to
  its default; invalid array items and record entries are skipped. An element this reader cannot
  render gives way to its children, and one without children is skipped. A Button without a message
  this reader understands still renders, disabled.
- A required enum or a required numeric range cannot widen: an older reader rejects the unknown value and
  drops the whole element. A wider choice needs a new optional prop or a new component.
- A Button message cannot contain a literal `{…}`: readers treat it as a placeholder, and no escape can be
  added that older readers would honor.
- `fixtures/` holds complete inputs in the stored format. Tests require every fixture element to
  render as written and every component and token value to appear in some fixture. Never edit a
  fixture to fit a schema change. Mobile tests against the same files, exported as
  `@cherrystudio/gen-ui-protocol/fixtures/<name>.json`.
