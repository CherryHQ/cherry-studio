# Agent Note: GenUI composition and interaction across chat and plugins

Status: implemented

English | [中文](2026-12-27-gen-ui-composition.zh.md)

## Problem

Yesterday an answer listed three failed checks. Today the live sidebar shows one. A user filtering yesterday’s answer expects three, even offline. A user opening the live row expects the right PR even if the list has reordered. Both views need the same table, yet they disagree about what may change and who may act.

The protocol must preserve meaning across streaming, replay and platform changes. The first test is a table with a flexible title, status badge, filter and row action.

## Current behavior and evidence

The [protocol core](2026-12-14-gen-ui-protocol-core-module.md) optimizes for a portable answer and a form that sends a message. Probes against [the write schema](../../../../packages/gen-ui-protocol/src/schema.ts) at `18b96e454b4e` isolated three limits.

| Original control | Rejected at `18b96e454b4e` | Reason at that revision |
| --- | --- | --- |
| Standalone `Badge`, scalar `Table` | Put the badge in a cell or a `List` item | Cells accept strings, numbers or null. Items accept strings. Neither leaf has a place for child IDs. |
| Two equal `Grid` columns | Add `widths` for content and remaining space | Column count carries no sizing intent. |
| `Button` with label and message | Replace the message with `actionRef` | The only defined effect is sending text. |

At that revision the [catalog](../../../../packages/gen-ui-protocol/src/catalog.ts) closed each prop shape. The [desktop adapter](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx) flattened cells, identified tabs by position and passed button messages to chat. [Form state](../../../../packages/gen-ui-protocol/src/form.ts) resolved placeholders, with no relationship between a field and the visible rows. Relaxing validation alone leaves the reader, adapter and text export without semantics.

### Why adding widgets keeps exposing the same limits

The original catalog used `container` to distinguish leaves from ordered children. Generic containers expressed order but lacked child roles. Tables encoded columns and rows in props, while tabs relied on special parent checks. A model can identify every component and still have no legal place to put it. Prompting helps choose existing components but cannot expand the set of representable structures.

Data can also be the limiting factor. A `Chart` takes categories and equal-length series. A scatter plot with independent x coordinates per point cannot preserve its numeric spacing under that contract. Nesting it in a more flexible container cannot supply the missing coordinate semantics.

## Bounded context and domain model

### What was said and what the reader is doing

Chat owns what was said. A plugin owns what is true now. GenUI owns how a particular revision can be read and manipulated. It treats a repository and PR number as display data. Only the [plugin host](2026-12-27-plugin-ui-surfaces.md) knows how to navigate to them.

| Domain concept | Identity and consistency boundary |
| --- | --- |
| Document | The source identifies one message part or contribution. Each complete revision is an immutable snapshot of roots, elements and their references. Publish the whole validated revision together. |
| Element | An ID within a document identifies a meaningful object across revisions. Its parent defines its role, such as a table row or a cell. Position affects presentation only. |
| View instance | Each mount has its own identity, accepted revision, field edits and selection. Two windows can read one document with different filters. |
| Intent | A value describing a local edit, message submission or external request. Only the receiver can accept it. An action reference carries no authority. |

A document and a view instance are separate aggregates. Sorting a view never writes to the document. Accepting a new document revision reconciles the view against surviving identities. These boundaries do not require new services or database tables.

## Ownership and boundaries

| Decision | Owner | Input and observable result |
| --- | --- | --- |
| Retain or refresh | Chat or plugin | Chat persists original input. A live source supplies ordered revisions. Reopening history cannot fetch fresh plugin data implicitly. |
| Admit content | Protocol | Check roles, references and values. Produce a preview, valid snapshot or diagnostic. The same content yields the same reading order and text fallback. |
| Apply a gesture | View instance | Compute visible rows from accepted values and local choices. The platform owns measurement, focus and accessibility. |
| Perform an effect | Chat or plugin host | Chat submits an explicit message. A live host checks the binding for the originating instance, revision and action reference before dispatch. |

## Invariants

1. Child roles and cardinality must agree. Every referenced child has one parent. IDs are unique, links resolve and cycles are forbidden at completion.
2. The same ID cannot silently change its target. Only compatible field types retain edits. Filtering hides a row without deleting it.
3. A gesture has one effect. Local changes cannot send messages. Missing bindings never become chat submissions. Treat expression-like strings as data.
4. A saved snapshot cannot restore live authority. A stale view cannot overwrite a later accepted revision.

## Lifecycle, failure, and recovery

```mermaid
stateDiagram-v2
  [*] --> Preview
  Preview --> Preview: append
  Preview --> Ready: validate complete input
  Preview --> Readable: interrupted or invalid
  Ready --> Ready: edit or accept newer snapshot
  Ready --> Readable: source retired
  Readable --> [*]: unmount
  Ready --> [*]: unmount
```

During streaming, show readable subtrees. A complete local filter may update the preview. An unfinished control cannot dispatch. On interruption retain readable content. Report invalid completed tool input to the producer for correction. During a live refresh keep the last valid snapshot if the replacement fails validation.

Suppose revision 7 shows PR 42 in row two. The user selects failed checks. Revision 8 moves PR 42 to row one. Keep the filter and expansion by ID. Discard an old click carrying revision 7 at the host. Release removed controls only after a complete replacement. Unmount releases instance state. Reopening history starts with saved content and no live bindings.

## Falsifiable assumptions and revisit conditions

A PR table and a task list should share row composition, filtering and ordering. If either requires a business name in the protocol, review the missing role or value type. If a second renderer cannot reproduce the same filtered order from the same snapshot and edits, move that decision into the protocol before extending the catalog.

## Alternatives considered

A widget per use case grows the tool schema and repeats behavior. Free HTML sacrifices portable rendering. [OpenAI Intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/) demonstrates interactive streaming with sandboxed programs. Requiring a compiler and runtime on every client now would also require a new execution and replay contract.

## Decision

The common contract is the document and its allowed transitions. Cherry retains its protocol and desktop renderer. OpenUI remains a reference for authoring and evaluation.

The diagram below covers chat and server TSX. [Live views](2026-12-27-gen-ui-live-views.md) let an approved plugin keep React state and local callbacks in a Web Worker. The portable document, chat history and host controls keep their current roles.

### Input syntax, execution and deployment

Chat keeps structured `render_ui` input by default. Plugin authors can write the same tree in TSX. Both paths share the protocol document and component mapping. No new compiler service, HTTP listener or resident process is required. Model requests use the existing provider. Local interactions in an existing answer work without a model connection.

```mermaid
flowchart TD
  JSON[Model tool arguments] --> Check[Schema and structural checks]
  TSX[Plugin TSX] --> Build[Plugin build JSX transform]
  Build --> Producer[Authorized plugin runtime]
  Producer -->|serializable nodes| Check
  Check --> Doc[GenUiDocument]
  Doc --> Adapter[toRenderSpec]
  Adapter --> Registry[json-render registry]
  Registry --> UI[Cherry components]
  UI -->|local event| State[Instance state]
  State --> Adapter
  UI -->|explicit action| Dispatch[Host checks binding]
```

- Plugin tooling parses TSX and lowers tags to [SDK node constructor calls](../../../../packages/plugin-sdk/src/server/genUi.ts). The build only transforms syntax. An authorized plugin constructs nodes from live data at runtime. Accept only static data without execution rights. The abstract syntax tree (AST) stays in the build. Only protocol data crosses the boundary. Reject React elements, closures and module paths.
- Structured model input already encodes tree relationships. No JSX conversion is needed. During streaming, the client previews with tolerant `readGenUi` and enables only complete, verifiable local controls. On completion the [tool entry](../../../../src/main/ai/tools/adapters/aiSdk/builtin/GenUiTool.ts) validates strictly and returns structural errors. History retains original input without compiler ASTs or live action bindings.
- The desktop [adapter and registry](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx) project validated nodes into [json-render](https://github.com/vercel-labs/json-render). The adapter orders cells and passes display values and child IDs. Model objects cannot supply expressions. The renderer keeps field values, selected tab IDs and sort choices local to each mount. The [protocol](../../../../packages/gen-ui-protocol/src/table.ts) determines visible row order.

### When an AST or sandbox helps

[OpenUI's streaming parser](https://github.com/thesysdev/openui/blob/10e7c709c56425341a3282514c44bc8997c6b161/packages/lang-core/src/parser/parser.ts) parses a compact language into statements and expressions for [runtime evaluation](https://github.com/thesysdev/openui/blob/10e7c709c56425341a3282514c44bc8997c6b161/packages/lang-core/src/runtime/renderer/runtime.ts). [A2UI](https://github.com/google/A2UI/blob/dcc9f1820f6daacb2b8cd78ef2aa630c7f517651/specification/v0_9/docs/a2ui_protocol.md) sends separate component and data updates. Both let the host implement components.

If long JSON outputs prove expensive or unreliable, compare structured input, OpenUI Lang and restricted JSX on identical tasks. Record time to first usable control, output tokens, final structural validity, interaction correctness and interruption recovery. A client can parse restricted JSX into an AST, admit only catalog tags, literals and declared references, then lower to the same nodes. Reject imports, functions, arbitrary calls and unknown tags. Keep readable text on parse failure and never fall back to executing source.

Hiding successful rows needs only local state. Evaluate programmable execution when a model must supply a new algorithm, such as simulating a queue across linked charts as a slider moves. Arbitrary callbacks still need an execution environment after parsing. A future sandbox would receive only answer data and events and emit validated UI updates. Give it no direct network, file, host DOM or plugin access. Terminate on timeout and retain the last readable snapshot. This execution path is out of scope for delivery.

### Choosing an extension

The [layout proposal](../../proposed/architecture/2026-12-30-gen-ui-layout-composition.md) would allow passive grouping inside a button. Until it ships, only inline children are supported. The document structure, single-effect rule and replay contract here still apply.

1. Compose first. Retain flat elements and `children` references. Declare permitted child types and cardinality per parent. Rich tables contain rows. Each direct child of a row occupies one cell in column order. Wrap several controls in one `Stack` to share a cell. Each rich list item is also one subtree. Structural checks, tolerant reading and text export share these role definitions.
2. Add a primitive when reusable data semantics or native behavior are missing. A new chart kind needs coordinates, units, missing-value rules and a text alternative. Keep business nouns in the data instead of adding a PR node.
3. Use a plugin WebView for author CSS, continuous selection, virtualization and editor lifetimes. Fixed-size slots accept only the property subset declared by the host.

**Composition.** A `Table` accepts scalar `rows` or `TableRow` children, never both. A `List` accepts strings or subtrees. Authors can hide markers, set a preview count and name the local expand and collapse controls. A `Button` can combine `Icon`, `Text` and `Badge` children while keeping its full `label` for assistive technology and older readers. Validation rejects broken references, cycles, multiple parents and rows whose cell count differs from the column count. Grids and tables support content and flexible tracks. Narrow tables wrap controls and retain the full accessible label when text is truncated.

For example, row `pr-42` can reference `title-42`, `status-42` and `open-42` in column order. These resolve to text, a badge and a button. A button declares either a message or an `actionRef`. A missing binding disables the action. A copied reference in chat never sends a substitute message.

**Local interaction.** A filter compares a field selection with a declared data key. Text and numeric sorts preserve the source order of ties and put missing values last. Neither operation rewrites the snapshot. The plugin SDK produces the same data from TSX without serializing callbacks.

**Execution boundary.** Running model-supplied programs remains a research question. The reader has no expression language, network access or script evaluator.

## Compatibility and migration

Chat tools reject plugin-only action references and filters that can hide their own controls. History retains the original input. If a saved document exceeds the structural limits, the reader keeps up to 65,536 characters of display text with no actions. Unreadable cell references leave their column empty. Copy and Markdown export preserve rich-cell order. Nested tables flatten to text before the outer table escapes the cell once.

The [content boundary](2026-12-28-gen-ui-content-protocol.md) decouples plugin entry artwork from the document icon catalog and specifies how compact slots consume existing nodes. This decision continues to govern composition, local edits, chat replay and text export.

## Consequences

Portable documents can describe a row without knowing its business domain. A new value type or child role still requires changes in validation, reading, rendering and export. Node and depth limits bound the work. Generation cost and invalid-output rates with larger schemas still need measurement against compact inputs.

## Verification

- AC1 — `packages/gen-ui-protocol/tests/composition.test.ts` checks rich cells and button content and rejects nested controls, dangling references, invalid roles and mixed representations.
- AC2 — `packages/ui/src/components/composites/gen-ui/__tests__/composition.test.tsx` exercises input and tab identity across streaming and reordering, local list expansion and keyboard activation of composed buttons. A 380 px Electron view kept the full title accessible and the action in reach.
- AC3 — `packages/ui/src/components/composites/gen-ui/__tests__` covers local filtering and sorting, disabled unbound controls and one legacy submission with filled values. `GenUiTool.test.ts` and `MessageGenUi.test.tsx` follow a corrected table from chat validation to a single explicit send.
- AC4 — `packages/gen-ui-protocol/tests/fixtures.test.ts` and `composition.test.ts` check tolerant replay, original values, readable siblings and Markdown cell order. `messageMenuBarActions.test.tsx` and `find.test.ts` check that copy and export retain task statuses and omit action bindings.
- AC5 — `packages/plugin-sdk/tests/genUi.test.tsx` matches TSX output to the shared `tasks.json` fixture. `src/renderer/components/plugins/__tests__/PluginSurface.test.tsx` exercises the live binding and its inert replay.
- AC6 — `packages/plugin-cli/tests/vite.test.ts` builds and runs the plugin authoring path without a compiler service. The same task fixture remained filterable in offline Electron with no dispatch from unbound buttons.
- AC7 — `src/renderer/components/plugins/__tests__/PluginSurface.test.tsx` models two windows with independent mounts. History retains three failures when the live count drops to one. A failed refresh keeps the last reading and disables its actions.
