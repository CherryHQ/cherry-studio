# Generative UI protocol

The contract for generative UI, shared by Desktop and Mobile. A model writes a UI as `{ "elements": [...] }`,
today as the `render_ui` tool input; a conversation stores it exactly as written, and every reader renders it
through this package. It depends on Zod and partial-json and carries no React or renderer code.

Published as `@cherrystudio/gen-ui-protocol` through the repository's Changesets release workflow.
Run `pnpm --filter @cherrystudio/gen-ui-protocol test`, `typecheck` and `build`. External consumers
enter through the package exports.

## Interface

- `readGenUi(source, { complete })` reads a UI leniently into the document every reader renders. The source
  is the tool arguments as text or a stored input, and a JSON-encoded `elements` array is decoded without
  changing the original. Complete text that does not parse reads as nothing. The document has a root, nodes by
  ID with defaults filled in, and the form fields. An Image carries its source kind (URL, file, or absent when
  no reader may load it), a Metric carries the tone of its change, and an Image or Chart says whether it
  waits for the rest of its props. Every other node keeps the props the model wrote; a reader converts them
  further only for its own renderer. Overly deep history falls back to at most 65,536 characters of display text
  without controls. A rich table with unreadable column positions falls back to its cell contents.
- Pass `{ complete: false }` while input streams. It is then read as far as it has arrived: a Metric, Progress,
  Badge, Button or Icon appears only once it is complete, an Image or Chart written last is listed with its
  size so a placeholder can hold its space, each Grid counts in `waiting` the children with nothing to show yet,
  and the document stays `undefined` until something other than a Stack can render.
- `resolveGenUiForm(document, values)` turns the values a user entered into each field's shown value and each
  Button's state: the message a click sends, or none while a required field the message references is empty
  or the filled message is blank. A message that references a field the form lacks can never send.
- `genUiToMarkdown(document)` writes the UI as Markdown for wherever it cannot be drawn. It escapes rich cell text once
  at the table boundary. Pass `{ includeImages: false }` to keep image descriptions without embedding remote images.
  `genUiToPlainText(document)` provides display text for the clipboard. Both omit fields, Buttons, Icons and Dividers.
- `collectGenUiIssues(input, { localImages, actionRefs })` takes an input the strict schema has accepted and returns, as
  ordered `GenUiIssue` records, what the schema cannot express: duplicate element IDs or field names, missing
  children, an element listed as a child twice or nested inside itself, misplaced Tabs and Tab elements, Button
  placeholders that name no field, field defaults outside their options, Chart series without exactly one value
  per category, pie Charts with more than one series or a negative value, and Images whose source no reader
  loads. A filter control must live outside the table it filters. Pass `{ actionRefs: false }` in chat, where
  Buttons must send a message. Plugin hosts can bind action references.
  Pass `{ localImages: false }` to also report image files a conversation cannot show.
  `formatGenUiIssue` turns each record into an English sentence for the model; a renderer localizes the records
  itself.
- `genUiCatalog` defines every component: its group, whether it holds children, its description and its props.
  Props expose design tokens only. `.default()` marks a token's default value. `Icon.name` is the portable
  meaning. `GEN_UI_LUCIDE_ICONS` maps known names to glyphs. An optional `symbol` can name any local glyph
  in kebab case (up to 64 characters), such as `git-branch`. A reader that lacks the glyph renders `name`.
  Readers never treat a symbol as a URL, file path or module specifier.
- `genUiInputSchema` is the strict `render_ui` tool input schema. It admits only the current catalog and leaves
  defaults out, so a stored input is exactly what the model sent.
- `repairGenUiInput` decodes a JSON-encoded `elements` array once, returning a repaired input only if it
  satisfies the strict schema. Tool adapters use it before validation.
- `isGenUiToolName` recognizes the tool by its wire name in Assistant topics and Agent sessions.

Icons are decorative: readers hide them from screen readers, and the model says in text anything an icon means.

## Composing collections

The [tasks fixture](fixtures/tasks.json) pairs a local status filter with sortable rich rows.
Keep scalar tables in `props.rows` and string lists in `props.items`. For richer content, supply
`children` instead. Each List child is one item. Each Table child is a `TableRow`, whose children
occupy the columns in order. Wrap several controls in a Stack to share one cell. Stable element IDs
keep a row or tab associated with the same content when it moves.

Add `sort` to a column to opt into text or numeric ordering. A Table filter names a Select or RadioGroup
field and a column key. The optional `all` value clears the filter. Supply those keys in each rich
row's `props.data` or directly on each scalar row. Use null for a missing value.
`genUiTableOrder(table, document.nodes, values, sort)` returns source indices for one view.
It leaves the snapshot intact for export and replay.

The [button fixture](fixtures/button-content.json) shows a compact action. The [layout fixture](fixtures/layout.json)
groups Text, Icon and Badge inside a Button with auto-height Stacks and Grids. Use a `content` track
for the icon and a `fill` track for the title and metadata. Keep the full accessible name in `label`
and a base Icon `name` when specifying a newer `symbol`. Choose `truncate` for a single line or
`lineClamp` for one to three lines. In a definite-width horizontal container `basis: "fill"` shares or fills
available width (`basis-0`); in an auto-height vertical or content-sized container it preserves content
height (`basis-auto`) and grows only into spare space. Text export keeps the original strings.

Put fields, other actions, scrolling and overlays outside the Button. Scroll bounds the height of
a vertical region. Popover reveals its children. Menu takes one or more direct Button children.
Both overlays require a trigger label. Use the [catalog](src/catalog.ts) tokens for spacing,
alignment, dimensions, borders and themed surfaces. The host resolves them at the current width.

A plain List places actions on separate lines.
Its optional `preview` sets the visible count and the labels for expanding and collapsing the list.
Expanding a list changes only the current view.

A Button has exactly one effect. Chat authors use `message`. A live host can supply an opaque
`actionRef` instead and must verify its binding on every click. A saved document carries no authority.
Readers keep an unbound or ambiguous button disabled.

Writers check the schema and then call `collectGenUiIssues`. Documents support up to 1,024 elements
and 48 levels. Readers preserve available text when a history entry exceeds the traversal budget.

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
- A required enum or a required numeric range cannot widen: an older reader rejects the unknown value and
  drops the whole element. A wider choice needs a new optional prop or a new component.
- A Button message cannot contain a literal `{…}`: readers treat it as a placeholder, and no escape can be
  added that older readers would honor.
- `fixtures/` holds complete inputs in the stored format. Tests require every fixture element to
  render as written and every component and token value to appear in some fixture. Never edit a
  fixture to fit a schema change. Mobile tests against the same files, exported as
  `@cherrystudio/gen-ui-protocol/fixtures/<name>.json`.
