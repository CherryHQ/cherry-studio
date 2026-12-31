# Agent Note: Composing GenUI layouts inside host controls

Status: implemented

English | [中文](2026-12-30-gen-ui-layout-composition.zh.md)

## Problem

A user scanning the overview wants to open a pull request by clicking its icon, title, check status or the space between them. The title needs room to wrap. The number and checks must remain visible together underneath it. One Tab stop and one activation should open the review the user saw.

A plugin author should be able to rearrange that row in TSX and ship the change in a plugin update. A task with a due date needs the same layout. Neither example warrants a business component in Cherry, a new slot or a separate page.

## Current behavior and evidence

The [catalog](../../../../packages/gen-ui-protocol/src/catalog.ts) describes layout with finite properties. The [composition checks](../../../../packages/gen-ui-protocol/src/checks.ts) and [reader](../../../../packages/gen-ui-protocol/src/document.ts) allow passive groups inside a button and reject nested controls. At `72357f38ee79`, wrapping two inline labels in a `Stack` triggered a `buttonContent` error and dropped the group on read.

The [GitHub server](../../../../plugins/github/src/server/surfaces.tsx) defines the complete static row and its target. The [Worker](../../../../plugins/github/src/worker/ReviewSummary.tsx) filters items by reusing their IDs, labels and references. The [host](../../../../src/renderer/services/SurfaceWorker.ts) restores button content recursively. If a Worker regroups that content, the host checks every leaf in order before it accepts the frame.

## Bounded context and domain model

| Concept | Identity and lifetime | What can change |
| --- | --- | --- |
| Document | One answer or one published revision, with IDs local to that document | The author chooses reading order and grouping. The host resolves dimensions at each width. |
| Action | One control ID, full accessible label and one effect | A row may reflow or move. Its identity and visible facts stay together. |
| View | One mount presenting a document, with a current frame for a live view | Local filters, field edits, scrolling, focus and open overlays belong to that view. |
| Placement | A host contribution that contains a document | The host chooses the available space, ordering among contributions and allowed effects. |

For PR 42, the title, number and check status describe one action. The filter beside the list is a separate action. The surrounding branch selector and changes section can belong to other contributions. The [overview](../../../../src/renderer/components/plugins/AgentOverviewSlots.tsx) composes those siblings. A plugin can lay out its own subtree without importing or moving another contribution.

## Ownership and boundaries

- The [plugin server](../../../../packages/plugin-sdk/src/server/genUi.ts) supplies localized facts, the static fallback and current action bindings from one reading. Main retains the targets and validates each selection.
- The approved Worker chooses the visible rows and their internal layout with ordinary React and TSX. The server and Worker SDKs translate typed props and plugin-local components into catalog nodes before transmission. The Worker receives neither a DOM handle nor a renderer import.
- The [protocol](../../../../packages/gen-ui-protocol/README.md) owns portable values, legal child roles, reading order and text projection. Chat owns the original `render_ui` input and message submission.
- The [renderer](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx) maps nodes to Cherry controls. It measures, wraps, applies [design tokens](../../../../DESIGN.md), manages keyboard behavior and positions overlays. The [host extension protocol](2026-12-28-plugin-host-extensions.md) retains placement and permissions.

## Invariants

1. A completed tree has unique IDs, resolved children, one parent per non-root node and no cycles. Enforce the existing 1,024-element and 48-level limits on the fully projected document, including restored content.
2. An action has one focus target and one effect. A passive layout cannot introduce a second control, disguise another target or intercept a gesture. No effect follows from hover, reflow or focus alone.
3. One activation routes to a current local callback, a bound plugin selection or an explicit chat submission. A missing or stale binding never changes that choice. Appearance and element IDs grant no authority.
4. Resizing, switching themes and opening a menu leave the reading, other mounts, plugin registration and saved input unchanged. A document cannot place itself outside its allocated area.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  S[Server reading] -->|Server SDK resolves TSX| F[Validated fallback and bindings]
  S -->|Display props| W[Approved Worker]
  W -->|Worker SDK emits complete catalog frame| V[Check layout and bind actions]
  F --> V
  V -->|Accepted| P[Portable reader]
  V -->|Invalid current frame| D[Retire Worker and use current fallback]
  F --> D
  F -->|Initial or static view| P
  D --> P
  C[Chat or history] --> P
  P --> R[Host renderer]
  H[Host container] -->|Available space| R
  R -->|Resize, hover, focus, overlay| R
  R -->|Local click or typed field edit| W
  R -->|Bound selection| M[Main checks target]
  R -->|Explicit message| A[Chat checks submission]
```

While revision 7 is visible, a user opens its menu. Revision 8 reorders PRs 42 and 17. Retire the old events and dismiss the old menu before accepting a selection. Preserve the filter on the same mount. Restore focus to the surviving trigger by ID when available, otherwise to a safe control in that view. Never select the new occupant of a screen position.

Without Worker approval, render the current fallback. Ignore stale frames. On a malformed current frame, timeout or crash, follow [Worker recovery](2026-12-27-plugin-slot-web-worker.md) without replaying a gesture. A failed read leaves retained content inert. Withdrawal or unmount dismisses overlays and releases handlers. A fresh mount starts closed.

## Falsifiable assumptions and revisit conditions

A narrow review row and a task row should use identical primitives with different data. If either needs its business name in the registry, identify the missing layout constraint. If resizing requires a Worker round trip, return measurement to the renderer. Revisit complete frames only with measured interaction or focus failures on representative documents within today's limits.

## Alternatives considered

A Tailwind subset would give authors familiar spelling, but the SDK would have to parse classes, variants and conflicts. For example, the [renderer](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx) already maps `gap="sm"` to `gap-2`. Translating that class back to a token adds no layout capability. Keep Tailwind and DOM components in the renderer and in self-styled WebView pages.

A host template per plugin can reproduce today's review row but couples later arrangements to desktop releases. A second layout tree duplicates the document's child references and checks. Raw CSS and arbitrary component paths bypass host sizing and portability. Shopify Remote UI or Remote DOM would change synchronization and event handling without solving which content may be bound to a click.

## Decision

### One tree for four kinds of composition

Keep `elements`, ordered `children` IDs, the [React adapter](../../../../packages/plugin-sdk/src/worker/renderer.ts), complete frames and the existing event table. Provide the same layout vocabulary to server TSX, Worker TSX and model documents. SDK conveniences lower to ordinary catalog nodes, so the model sees one spelling for each capability.

| Capability | Author's choice | Host contract |
| --- | --- | --- |
| Layout | `Box` groups children, `Row` arranges them horizontally, `Stack` and `Grid` compose tracks, `Spacer` consumes spare space and `Scroll` bounds overflow. | Use a zero-gap `Stack` for `Box` and a horizontal `Stack` for `Row`. A spacer is an empty growing box. Reuse `content` and `fill` tracks. A bounded vertical scroller keeps keyboard focus visible. |
| Appearance | Gap, padding, margin, dimensions and limits, growth, shrinkage, basis, alignment, wrapping, surface, border, radius, text role, weight and tone. | Use optional finite tokens on applicable nodes. The host resolves them against the available space and theme. Exclude raw CSS, classes, arbitrary colors, negative offsets, overlap and visual reordering. |
| Interaction | One `Button` activates the entire row. `Popover` discloses content. `Menu` presents actions. Hover and focus use the host states. | Size the button to its content and give it one focus target. Give each overlay a labeled host trigger. Render its body outside the trigger. A menu takes labeled buttons. Escape dismisses either overlay and returns focus. |
| Content | Reuse `Text`, `Icon`, `Image`, `Badge`, `Input` and `Progress`. Allow `Text.lineClamp` to limit text to one, two or three lines. | Keep image policy, field state and value semantics. Single-line `truncate` retains its meaning. Reject a conflicting clamp. Clipping never shortens the accessible label or source text. |

A parent sets `gap`, alignment and wrapping. Its children can opt into `grow`, `shrink`, `basis` and `alignSelf`. A grid reserves intrinsic space for `content` and lets `fill` shrink before the row overflows. The renderer applies min/max sizes within the host bounds. Resizing reflows the same tree without a new frame.

The [sidebar badge](../../../../src/renderer/components/plugins/PluginSurface.tsx) already enforces a single line through `singleLine`. The [host layout proposal](../../proposed/architecture/2026-12-31-gen-ui-slot-layout.md) generalizes that renderer choice across mounts. The portable tree retains the same layout vocabulary and child rules.

Only `Scroll`, `Popover` and `Menu` need new node kinds. A popover takes a label and body children. A menu takes a label and one or more direct `Button` children. The host owns hover, focus, keyboard navigation, popup positioning and dismissal. A menu item uses the existing click route. Uncontrolled `Input` keeps its [local form state](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx). [Slot interactions](2026-12-31-plugin-slot-interactions.md) carry typed field edits to an approved Worker. The layout protocol adds no event, general RPC, DOM proxy, service or package permission.

### Author layouts with typed TSX props

Derive the props for both SDK entry points from the [catalog](../../../../packages/gen-ui-protocol/src/catalog.ts). Offer only the tokens applicable to each node. Keep `className`, raw `style` and HTML elements out of both TSX APIs and the write schema. The host can change its theme or CSS without changing a plugin document.

- Expand `Row` to `Stack` with `direction="horizontal"`. Reject a conflicting direction. Resolve the other shortcuts in the table before validation. Only catalog names reach the wire.
- Accept plain string children on `Text` and `Badge` as shorthand for `text` and `label` respectively. Keep the explicit props valid. Reject both forms together and nested elements in either leaf. The SDK consumes the string before the renderer can create a text node.
- Only passive layout wrappers (`Box`, `Row`, `Stack`, `Grid`, `Spacer`) may omit `id`. Reserve explicit IDs first, then assign unique document-local IDs to those wrappers. Preserve explicit IDs and reject duplicates. Actions, stateful controls and the approved leaves of a bound action keep stable explicit IDs across filtering and regrouping. Neither array position nor React `key` supplies that identity.

In this Worker example, the reading supplies the action, stable leaf IDs and localized values for both the live row and its fallback. The author can move the metadata into another group without renaming a fact.

```tsx
<ui.Button id={id} label={label} actionRef={openRef} variant="ghost" width="fill" align="start">
  <ui.Grid columns={2} widths={['content', 'fill']} gap="sm">
    <ui.Icon id={iconId} name="code" symbol="pull-request" />
    <ui.Stack gap="xs">
      <ui.Text id={titleId} lineClamp={2}>{title}</ui.Text>
      <ui.Row gap="sm" align="center" wrap>
        <ui.Text id={numberId} tone="muted">{numberLabel}</ui.Text>
        <ui.Badge id={checksId}>{checkLabel}</ui.Badge>
      </ui.Row>
    </ui.Stack>
  </ui.Grid>
</ui.Button>
```

Extend [composition](2026-12-27-gen-ui-composition.md) recursively. Inside a button, allow passive `Stack` and `Grid` groups around `Text`, `Icon` and `Badge`. Reject any nested action, field, scroll area or overlay at any depth. Render one actual button with valid inline descendants styled for layout. Its full area responds to pointer, Enter and Space. Put an independent menu beside it.

### Preserve what the user is activating

For an [action in a live view](2026-12-27-gen-ui-live-views.md), verify the current slot, ID, full label and exact `actionRef` first. Keep the [server's ownership of visible facts](2026-12-28-gen-ui-content-protocol.md).

- With no Worker children, restore the complete approved subtree recursively. A static package and a Worker that only filters rows need one layout definition.
- With Worker children, allow passive regrouping. In reading order, the leaf IDs, kinds and values must match the fallback action exactly once each. The host restores approved text, symbols and status tones. Only layout hints may differ. Reject missing, foreign, duplicated or altered facts. Inside an action, wrappers cannot clip content or set fixed heights. Only leaves already marked for truncation by the server may be shortened, within the approved limit. The renderer needs no knowledge of which text is the title.
- Validate the projected tree and event table together before publishing. A local callback cannot acquire an `actionRef`. Main rechecks the binding on activation. A valid layout alone cannot authorize an action.

GitHub supplies the original title, number and localized check status from one reading. Selection targets stay on the server. The overview shows one compact row for a single review and no filter. Activating the row opens details in the right panel. Longer lists support filtering and expansion. Independent header actions such as creation remain available when applicable. The badge count and other plugins are unaffected.

## Compatibility and migration

1. Extend the [portable core](2026-12-14-gen-ui-protocol-core-module.md) additively. Keep existing fixtures untouched and add new ones. Preserve old defaults, scalar forms, chat validation and tolerant streaming and history reads. When a reader cannot render a button's contents, fall back to its full label. On malformed or partial input, never promote an inner action to replace the outer one. An unfinished action stays inert. Plain text and Markdown keep source order and existing control omissions.
2. Update the host renderer, SDK authoring types, projection checks and their [author guidance](../../../../packages/plugin-sdk/README.md) together. Keep compact [read-only slots](../../../../src/shared/utils/pluginSurfaces.ts) restricted, with their text fallback. Model documents cannot supply plugin references, event tables or code. Publish no new vocabulary to writers ahead of reader support.
3. Ship GitHub layouts requiring new nodes or props only to a compatible host via the existing [package compatibility check](2026-12-29-official-plugin-online-updates.md). Keep `engines.cherry` at `>=2.2.12 <3` for the first release. The development host still uses that version number and the released `v2.2.12` lacks the Worker runtime for these slots. Raise the minimum before a future layout depends on a capability missing from a released host. The static path must work on every eligible host. Subsequent rearrangements within that vocabulary can ship as plugin updates. No stored answer migration or parallel compatibility renderer is needed.

## Consequences

A plugin can rearrange rows independently within the vocabulary its host supports. Extra groups count toward the frame budget. The host controls hit areas, contrast, focus and overflow. A new node kind needs reader support. Styling cannot change the content the user approved.

## Verification

- AC1 — Protocol `layout.test.ts` and SDK `genUi.test.tsx` exercised review and task rows with due dates. Protocol and publication tests rejected invalid properties, nested controls, broken trees and over-budget content.
- AC2 — Packaged Electron showed long English and Chinese titles at 260 and 420 CSS pixels in light and dark themes. All eight cases had two lines, readable numbers and checks, one visible focus target and no horizontal overflow.
- AC3 — Pointer, Enter and Space each opened PR 42 once in the packaged trial. A stale gesture after reordering opened nothing. `PluginSurfaceWorker.test.tsx` accepted regrouped facts and rejected substituted references, labels and deeply nested content.
- AC4 — Two mounted views stayed at one frame each through resize, expansion, scrolling, editing and popup dismissal. Filtering added one frame only to the first view. Electron checked that local interactions added no business reads. Renderer `layout.test.tsx` checked Escape focus recovery and retired menus.
- AC5 — `trial.sh --verify` checked a single row, filtering with multiple reviews and badge counts. With six synthetic items, the packaged GitHub Worker expanded and filtered only the active view. Static rows opened PR 42 with approval withheld and with a rejected frame. `PluginSurface.test.tsx` disabled a retained action after a failed read.
- AC6 — Protocol fixtures, read and write tests, chat tools and message rendering covered history, interrupted streams, text export and explicit sends. Malformed nested actions and unbound references could not navigate.
- AC7 — `officialDownload.test.ts` and `trial.sh --updates` checked version selection. Two windows of the same client skipped an incompatible fixture and changed row padding from 4 to 8 CSS pixels on update. The historical `v2.2.12` binary did not participate as a runtime.
- AC8 — SDK `genUi.test.tsx`, `worker.test.tsx` and type checks covered shorthand expansion, generated IDs and stable explicit IDs. Protocol write tests rejected raw styles and class names.
