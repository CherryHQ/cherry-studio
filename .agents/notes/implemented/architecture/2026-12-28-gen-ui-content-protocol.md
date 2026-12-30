# Agent Note: GenUI content stays independent of plugin placement

Status: implemented

English | [中文](2026-12-28-gen-ui-content-protocol.zh.md)

## Problem

A user filters an overview to failed checks, opens PR 42 and later reads a saved answer about it offline. The filter belongs to that view. The click needs a current target. The saved answer must still say what it said yesterday. Changing the plugin logo, removing its page or disabling its Worker should never change the meaning of the answer.

## Current behavior and evidence

[Server TSX](../../../../packages/plugin-sdk/src/server/genUi.ts) already composes portable nodes. The [GitHub summary](../../../../plugins/github/src/worker/ReviewSummary.tsx) uses React state to filter them. The [host projection](../../../../src/renderer/services/SurfaceWorker.ts) restores each bound button's visible content from the current server document.

Before this decision, the [plugin declaration](../../../../packages/plugin-sdk/src/server/surfaces.ts) relied on `GenUiIconName` for entry artwork. Even a workspace source without a document needed a lookup in the content renderer. The [slot adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) now resolves package artwork independently. The shared vocabulary for model output, history and other readers stays unchanged.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Document | One immutable revision of display nodes. An element ID identifies a meaningful object inside it. |
| View | A mount owns local edits and focus. Two views of the same reading can show different subsets. |
| Gesture | A user activates a control on the displayed revision. A live frame also identifies its mount and frame number. |
| Binding | The receiving host privately maps an opaque reference to a current target. The reference alone grants nothing. |

A `Badge` inside a document is a visual value. A sidebar badge is a host contribution with a name, order and visibility choice. The latter can present the former. A document with two badges still registers zero slots.

## Ownership and boundaries

- [GenUI composition](2026-12-27-gen-ui-composition.md) owns node semantics, child roles, local edits, readable fallbacks and text projection. The desktop maps them to themed Cherry controls through the existing [json-render registry](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx).
- The plugin supplies localized content and a server fallback. An approved [live view](2026-12-27-gen-ui-live-views.md) can use React state and callbacks inside its Worker. The host owns DOM, keyboard behavior and accessibility.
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
  Server -->|Badge or setup guidance| Compact[Host checks read-only content]
  Compact -->|Supported| Reader
  Compact -->|Unsupported| Text[Text only, no actions]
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

## Decision

### Choose the smallest presentation

| Need | Authoring path | Effect boundary |
| --- | --- | --- |
| A sidebar value or setup guidance | Compose a compact, read-only group of existing `Icon`, `Text` and `Badge` nodes with server TSX. | Host owns visibility, sizing and any separate recheck control. No Worker or page is required. |
| A list, form, sort or disclosure | Use the ordinary document and built-in local controls. | Local values stay with the mount. Chat can send a validated `message` only on explicit submission. |
| A custom filter across rows | Publish a fallback and display props in one read. The host keeps the fallback and passes only display props to an approved summary or dynamic header Worker. | React `useState` and callbacks run there. A local click returns an event ID scoped to the current mount, revision and frame. |
| A diff editor with custom CSS | Open an explicitly registered WebView through a bound action. | Page selection stays in the guest. Existing host confirmation governs commands and excerpts. |

### Keep the content portable

The [layout rules](2026-12-30-gen-ui-layout-composition.md) describe how an action can reflow while keeping its approved content. This decision still separates document content from placement and governs compact read-only views.

Reuse the same display nodes in chat, Agent and plugin slots. For a sidebar badge or setup hint, the host accepts read-only content within the available space. Keep that check at the slot boundary. The plugin composes the layout and supplies localized text. The host applies the theme, spacing limits and accessible control semantics. If a reading contains unsupported status content, show its text projection without actions. Summaries and dynamic headers remain interactive. No slot ID or plugin-specific node enters the document.

### Use the existing document and event path

Keep `Icon.name` as the portable fallback and read existing `pull-request` and `create-pull-request` symbols. An optional `symbol` names a local icon in kebab case, such as `git-branch`. Readers look up the glyph in their local library and fall back to `name` when unavailable. Adding a glyph needs no protocol entry. Resolve entry artwork through the host contribution. The [content icon catalog](../../../../packages/gen-ui-protocol/src/catalog.ts) no longer determines which plugins can display a logo. Keep the current chat image rules separate from package artwork.

The following buttons can coexist in an approved Worker. The first changes the visible rows. The second requests the exact action already displayed in the server fallback.

```tsx
<ui.Stack id="actions" gap="xs">
  <ui.Button id="filter" label={filterLabel} onClick={() => setFailedOnly((value) => !value)} />
  <ui.Button id={item.id} label={item.label} actionRef={item.openRef} />
</ui.Stack>
```

The local callback stays in the Worker. The host can return its transient event ID only while that frame is on screen. For the bound button the host checks the ID, label and exact `actionRef` against this slot's fallback and restores its approved content while keeping the allowed grouping. Only an actual activation reaches `plugin.surface.select`. Keep targets, RPC clients and credentials on the server. Neither a content document nor a Worker frame can name a program to execute.

## Compatibility and migration

The [slot interaction proposal](../../proposed/architecture/2026-12-31-plugin-slot-interactions.md) would generalize the adapter's call to `plugin.surface.select`. Until it ships, the adapter still selects pages. The content schema continues to carry only references, with targets and executable behavior outside the document.

The host retains the [protocol core](2026-12-14-gen-ui-protocol-core-module.md), existing TSX transform, Worker approval and [recovery rules](2026-12-27-plugin-slot-web-worker.md). The slot adapter still supports older icon names. Readers keep published icon names, legacy scalar rows and original `render_ui` arguments. No document rewrite, new evaluator, RPC dispatcher or backend service is needed.

## Consequences

Plugin authors can change branding and layout without changing stored documents. They supply readable fallback text for small slots and derive both the interactive view and fallback from one reading. The host enforces the available space, handles accessibility and rejects stale actions. Rich page interactions still need an isolated WebView.

## Verification

- AC1 — The protocol fixtures and `PluginSurfaceSlots.test.tsx` keep document symbols and labels portable. Two launchpad entries have distinct artwork. A standalone status needs no page or new node type.
- AC2 — `SurfacePublication.test.ts` keeps text and removes interactive status controls. The [380 px setup hints](https://github.com/CherryHQ/cherry-studio/pull/30633/artifacts/1) and [62 × 16 px PR badges](https://github.com/CherryHQ/cherry-studio/pull/30636/artifacts/1) fit both themes. The accessible badge label includes the number and failed check count.
- AC3 — `PluginSurfaceWorker.test.tsx` and the packaged `build.test.ts` isolate two mounts sharing a reading. Keyboard filtering retained focus and caused no extra read or selection. The sibling, registration and preferences stayed independent.
- AC4 — The Electron replay rejected the old gesture after reordering and opened PR 42 once on a new gesture. Worker tests reject changed labels, action references and substituted children. Main checks the binding against the active reading.
- AC5 — The server-only package opened the same PR. `PluginSurfaceWorker.test.tsx` and `PluginSurface.test.tsx` cover Worker failure, a failed read with inert actions and recovery without replay.
- AC6 — The protocol reader and writer tests, `MessageGenUi.test.tsx` and the Worker tests cover offline replay, local controls, text export and rejection of cross-context actions. Explicit chat submission sent one message.
