# Agent Note: GenUI content stays independent of plugin placement

Status: proposed

English | [中文](2026-12-28-gen-ui-content-protocol.zh.md)

## Problem

A user filters an overview to failed checks, opens PR 42 and later reads a saved answer about it offline. The filter belongs to that view. The click needs a current target. The saved answer must still say what it said yesterday. Changing the plugin logo, removing its page or disabling its Worker should never change the meaning of the answer.

## Current behavior and evidence

[Server TSX](../../../../packages/plugin-sdk/src/server/genUi.ts) already composes portable nodes. The [GitHub summary](../../../../plugins/github/src/worker/ReviewSummary.tsx) uses React state to filter them. The [host projection](../../../../src/renderer/services/SurfaceWorker.ts) restores each bound button's visible content from the current server document.

The [plugin declaration](../../../../packages/plugin-sdk/src/server/surfaces.ts) uses `GenUiIconName` for entry artwork. The [slot adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) looks it up in the content renderer even for a workspace source with no GenUI tree. Adding a plugin logo would enlarge a vocabulary shared with model output, history and other readers.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Document | One immutable revision of display nodes. An element ID identifies a meaningful object inside it. |
| View | A mount owns local edits and focus. Two views of the same reading can show different subsets. |
| Gesture | A user activates a control on the displayed revision. A live frame also identifies its mount and frame number. |
| Binding | The receiving host privately maps an opaque reference to a current target. The reference alone grants nothing. |

A `Badge` inside a document is a visual value. A sidebar badge is a host contribution with a name, order and visibility choice. The latter can present the former. A document with two badges still registers zero slots.

## Ownership and boundaries

- [GenUI composition](../../implemented/architecture/2026-12-27-gen-ui-composition.md) owns node semantics, child roles, local edits, readable fallbacks and text projection. The desktop maps them to themed Cherry controls through the existing [json-render registry](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx).
- The plugin supplies localized content and a server fallback. An approved [live view](../../implemented/architecture/2026-12-27-gen-ui-live-views.md) can use React state and callbacks inside its Worker. The host owns DOM, keyboard behavior and accessibility.
- The [host extension protocol](2026-12-28-plugin-host-extensions.md) chooses placement, artwork and allowed interactions. The plugin server owns business facts. Main resolves navigation and approval. Chat owns recorded input and explicit message submission.

## Invariants

1. A document cannot register a plugin, slot, route, package asset, capability or command. A different enclosing entry must not require a different content schema.
2. An icon conveys a semantic hint. Keep the fact in readable text and the full accessible label on a truncated action. Never identify an object by its position, color or glyph.
3. One gesture has one destination. An unbound or stale reference cannot become a local callback, a message or another selection.
4. A local edit leaves the reading, shared badge, registration, user preferences and history untouched. A saved answer cannot restore executable state.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Chat[Chat tool input or saved answer] --> Reader[Portable document reader]
  Server[Server TSX] --> Host[One scoped reading in the host]
  Host --> Fallback[Current fallback document]
  Fallback --> Reader
  Host -->|Display props| Worker[Approved React Worker]
  Worker -->|Frame and local event IDs| Check[Host checks against fallback]
  Check -->|Accepted nodes| Reader
  Check -->|Failure| Fallback
  Reader --> UI[Themed host controls]
  UI -->|Built-in edit| Local[State in this mount]
  UI -->|Current local event ID| Worker
  UI -->|Bound plugin selection| Main[Main validates reference]
  UI -->|Explicit chat submission| Send[Chat validates message]
```

When revision 8 reorders reviews, keep the filter on the same mount, retire revision 7's events and show the current fallback until the next valid frame. Reject a late click. A new click on 42 must resolve to 42 even if 43 is now first. If the Worker stalls, restore the fallback without replaying input. If the data read fails, keep any last readable content with actions disabled. Account or scope withdrawal clears the old content and bindings.

## Falsifiable assumptions and revisit conditions

A plugin should be able to change its brand and add a launchpad page while the tool schema, document fixtures and exports remain identical. A second plugin should be able to show its own state with existing nodes. Revisit the node vocabulary when a concrete example demonstrates a reusable meaning, accessibility requirement or interaction that existing compositions cannot express.

## Alternatives considered

A GitHub row type or an asset resolver in the catalog would make portable readers depend on an installed plugin. A second expression language duplicates React state and the existing local controls. Running plugin React in the window or embedding a page for each row would give up the current isolation or host layout.

## Proposal

### Choose the smallest presentation

| Need | Authoring path | Effect boundary |
| --- | --- | --- |
| A sidebar value or setup guidance | Compose a compact, read-only group of existing `Icon`, `Text` and `Badge` nodes with server TSX. | Host owns visibility, sizing and any separate recheck control. No Worker or page is required. |
| A list, form, sort or disclosure | Use the ordinary document and built-in local controls. | Local values stay with the mount. Chat can send a validated `message` only on explicit submission. |
| A custom filter across rows | Publish a fallback and display props in one read. The host keeps the fallback and passes only display props to an approved summary or dynamic header Worker. | React `useState` and callbacks run there. A local click returns an event ID scoped to the current mount, revision and frame. |
| A diff editor with custom CSS | Open an explicitly registered WebView through a bound action. | Page selection stays in the guest. Existing host confirmation governs commands and excerpts. |

### Keep the content portable

Reuse the same display nodes in chat, Agent and plugin slots. For a sidebar badge or setup hint, the host accepts read-only content within the available space. Keep that check at the slot boundary. The plugin composes the layout and supplies localized text. The host applies the theme, spacing limits and accessible control semantics. If a reading contains unsupported status content, show its text projection without actions. Summaries and dynamic headers remain interactive. No slot ID or plugin-specific node enters the document.

### Use the existing document and event path

Keep `Icon.name` as the portable fallback and read existing `symbol` refinements, including `pull-request` and `create-pull-request`. Resolve entry artwork through the host contribution. The [content icon catalog](../../../../packages/gen-ui-protocol/src/catalog.ts) no longer determines which plugins can display a logo. Keep the current chat image rules separate from package artwork.

The following buttons can coexist in an approved Worker. The first changes the visible rows. The second requests the exact action already displayed in the server fallback.

```tsx
<ui.Stack id="actions" gap="xs">
  <ui.Button id="filter" label={filterLabel} onClick={() => setFailedOnly((value) => !value)} />
  <ui.Button id={item.id} label={item.label} actionRef={item.openRef} />
</ui.Stack>
```

The local callback stays in the Worker. The host can return its transient event ID only while that frame is on screen. For the bound button the host checks the ID, label and exact `actionRef` against this slot's fallback and restores its approved children. Only an actual activation reaches `plugin.surface.select`. Keep targets, RPC clients and credentials on the server. Neither a content document nor a Worker frame can name a program to execute.

## Compatibility and migration

Preserve the [protocol core](../../implemented/architecture/2026-12-14-gen-ui-protocol-core-module.md), existing TSX transform, Worker approval and [recovery rules](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md). Read old contribution icon names at the package boundary. Move callers to the slot contract before removing legacy lookups from new registrations. Preserve published icon names, legacy scalar rows and original `render_ui` arguments. No document rewrite, new evaluator, RPC dispatcher or backend service is needed.

## Acceptance criteria

- AC1 — Two different entry logos and a plugin with no page render the same status content without changing the GenUI schema. Existing icon symbols keep their fallback and readable text without the plugin installed. (verification: protocol fixtures and renderer tests)
- AC2 — The status fits the sidebar row and the setup hint stays readable at 380 px in both themes. An interactive tree in a read-only slot falls back to text and dispatches nothing. (verification: renderer and packaged Electron)
- AC3 — Filtering in one of two mounts preserves focus and the other mount's rows, badge count and preferences. It produces zero additional reads, selections or registrations. (verification: Worker integration tests and Electron trace)
- AC4 — After reordering, a stale gesture has no effect and a fresh activation opens PR 42 once. A changed business label, reference or replacement child cannot redirect it. (verification: projection and main publication tests)
- AC5 — With Worker approval absent or a Worker failure, the current server view still opens the correct target. A failed read disables old actions. Recovery replays nothing. (verification: packaged fallback and failure replay)
- AC6 — An offline answer retains its original facts, local controls and text export after plugin disable. Chat rejects plugin actions, plugin views reject chat submission, and a valid chat form still sends exactly once. (verification: strict writer, tolerant reader and chat renderer tests)

## Risks

Too narrow a compact layout can hide important status. Compare the same examples with the built-in view using both keyboard and screen-reader labels. A fallback and a Worker may drift if built from separate facts. Derive them from the same reading and test both paths together.
