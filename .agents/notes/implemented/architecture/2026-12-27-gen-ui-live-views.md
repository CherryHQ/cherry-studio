# Agent Note: React state and events in live GenUI views

Status: implemented

English | [中文](2026-12-27-gen-ui-live-views.zh.md)

## Problem

A reviewer clicks “Failed only” in the overview, receives a refreshed list and opens a remaining review. The filter belongs to that view. Which reviews exist belongs to the plugin server. Which review a click can open belongs to the host. A saved answer about yesterday's failures must still read the same offline. How can an author write the filter once in React without coupling these lifetimes?

## Current behavior and evidence

[GenUI composition](2026-12-27-gen-ui-composition.md) already supports local field edits, tabs and table sorting. The [server JSX runtime](../../../../packages/plugin-sdk/src/server/genUi.ts) calls node constructors and strips JSX metadata. It publishes data and has no React root to retain hook state. A [Button](../../../../packages/gen-ui-protocol/src/schema.ts) has exactly one of `message` and `actionRef`. Passing `onClick` through that document cannot preserve a closure.

A Chromium prototype sent a filtered list from a Web Worker to the host's [GenUiRenderer](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx). Updating props on a stable React root kept the filter. A separate slot test reproduced the reset when replacing that root. The [slot decision](2026-12-27-plugin-slot-web-worker.md) describes both experiments and owns package approval, mounting, account lifetime and Worker termination.

## Bounded context and domain model

| Concept | Meaning |
| --- | --- |
| Reading | An immutable set of display facts and approved actions at a host-issued `revision`. A refresh may replace it. |
| View | One `mountId` owns one React root and its local state. The same reading can feed several views. |
| Frame | One complete presentation of a reading. A local edit can produce many frames for one revision. Only the accepted frame is interactive. |
| Element | A stable `id` identifies the same object across reorderings. React's `key` controls component identity inside the Worker. Neither value grants permission. |
| Event | A particular control in one frame can invoke a local handler or request a bound host action. The destination is fixed when the host accepts the frame. |

## Ownership and boundaries

- The plugin server supplies data, translated labels and opaque references. Its scoped RPC context stays on the server.
- The plugin author uses normal React TSX in a separate Web Worker entry. React owns hook state, derives values and retains callbacks there.
- The host adapts a completed frame to the existing [catalog](../../../../packages/gen-ui-protocol/src/catalog.ts), [structural checks](../../../../packages/gen-ui-protocol/src/checks.ts) and [json-render registry](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx). Cherry controls own layout, theme, focus, keyboard input and accessibility.
- Chat owns the original `render_ui` input. The portable [protocol core](2026-12-14-gen-ui-protocol-core-module.md) stays independent of React, Workers and plugin identity.

## Invariants

1. One gesture has one destination. A local handler cannot dispatch a business action. A missing binding cannot become a chat submission.
2. Keep the React root on a same-scope props update. Replace the displayed tree and its event map together. Reject a stale mount, revision or frame before acting.
3. Only serializable data crosses the boundary. Functions, React elements, DOM events, CSS and executable strings never enter a portable document.
4. Local state cannot mutate the reading, change another mount or cause an implicit provider read. History and text export cannot restore live bindings.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Chat[Chat or saved input] --> Check[GenUI checks for the source]
  Server[Plugin server TSX] -->|fallback| Check
  Server -->|display props| Root[React root in Web Worker]
  Root -->|complete frame| Host[Host checks mount and binds events]
  Server -->|approved button contents| Host
  Host --> Check
  Check --> UI[Cherry controls via GenUiRenderer]
  UI -->|local click| Local[Host checks current event]
  Local -->|event ID| Root
  UI -->|business click| Select[Host validates current selection]
  UI -->|chat message| Reply[Chat checks submission]
```

On a new reading, retire the previous frame's callbacks, update props on the same root and display the current fallback until the first valid frame arrives. For local changes keep the accepted frame until its replacement passes validation. Drop late output. If the current frame is malformed or the Worker stops responding, use the [slot recovery policy](2026-12-27-plugin-slot-web-worker.md). A fresh mount starts from current facts with fresh state. Never replay an event.

## Falsifiable assumptions and revisit conditions

Full frames suffice for short summaries. In packaged Electron a synthetic reading at the limits of 65,536 UTF-16 code units of display props and 1,024 projected nodes retained the focused button across 20 rapid toggles. Recheck latency and element reuse before increasing those limits or adding incremental patches. A missing chart encoding still requires a catalog decision.

## Alternatives considered

A `Computed` expression language duplicates ordinary JavaScript for derived values. A remote DOM would also need to reproduce browser behavior that Cherry controls already provide. A WebView remains appropriate for a self-styled editor. Changing to OpenUI would still leave event ownership and replay to the host.

## Decision

### Author the interaction

The [Worker SDK](../../../../packages/plugin-sdk/src/worker/index.ts) uses the normal React JSX transform. The server supplies localized labels and stable item IDs. This simplified [GitHub view](../../../../plugins/github/src/worker/ReviewSummary.tsx) filters a reading without querying the server.

```tsx
import { useState } from 'react'
import { mountView, ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'

type Props = {
  items: { id: string; label: string; openRef: string; failed: boolean }[]
  showFailed: string
  showAll: string
}

function Summary({ items, showFailed, showAll }: Props) {
  const [filtered, setFiltered] = useState(false)
  return (
    <ui.Stack id="list">
      <ui.Button id="filter" label={filtered ? showAll : showFailed} onClick={() => setFiltered((v) => !v)} />
      {items.filter((row) => !filtered || row.failed).map(({ id, label, openRef }) => (
        <ui.Button key={id} id={id} label={label} actionRef={openRef} />
      ))}
    </ui.Stack>
  )
}

mountView(Summary)
```

The Worker entry bundles React and a matching custom renderer. After each React commit the adapter sends the complete component tree and a transient event table via `postMessage`. Closures stay in the Worker. The host creates real controls in the existing slot. This requires no DOM emulation in the Worker, JSX compiler service or separate backend.

### Route one gesture

A Worker can [regroup approved content](2026-12-30-gen-ui-layout-composition.md) inside a bound action. Frame replacement, gesture routing and callback retirement remain as described here.

| Author input | Accepted representation and effect |
| --- | --- |
| `onClick` | The Worker sends the button ID and an `eventId` in the transient table. The button has no business reference or message. A real activation sends only the scoped event back to the Worker. React may commit another frame. |
| `actionRef` | The ID, accessible label and exact reference must match one bound button in the current slot fallback. The host restores omitted content and accepts regrouping only when it preserves every approved leaf in order. Only a user activation enters `plugin.surface.select`. Main resolves the target. |
| `message` | Chat validates fields and submits a user message. Plugin frames reject this effect. Chat rejects plugin references and event tables. |

Scope each frame and event to `mountId`, `revision` and a monotonically increasing `frame` within that revision. Derive ownership from the channel. On a user gesture the host checks that the frame is still displayed. The Worker also checks the event against its current handler table before invoking the closure.

For a local button, the host checks the table entry, allocates a private reference disjoint from all business references and supplies it to the renderer's `actions` map using the existing `actionRef` shape. Do this before strict document validation. Reject duplicate, dangling or mixed bindings. Publish only after the complete projection passes schema, structure and source checks. Private references never reach main or storage. Retire obsolete callbacks on replacement or unmount.

## Compatibility and migration

[Plugin slot interactions](../../proposed/architecture/2026-12-31-plugin-slot-interactions.md) proposes extending local clicks to controlled fields and resolving form values for bound actions. The current click-only contract remains in effect until delivery. React state stays local and portable chat documents keep their existing behavior.

Keep the current server JSX import source for static documents and fallback. Opt into the Worker entry only for a view that needs custom interaction. Existing fields, tabs and sorting keep their current owners. The first new callback is `Button.onClick`. Controlled field callbacks, general server commands and model-authored programs are outside this change. Do not serialize the transient frame into history or extend the model tool schema.

## Consequences

[React's custom renderer API](https://github.com/react/react/blob/main/packages/react-reconciler/README.md) is experimental. Keep the React and reconciler versions paired in the Worker adapter. Verify state retention, focus and event retirement before upgrading either. Bound queued work and discard superseded frames so local interaction cannot build an unbounded backlog.

The [host channel](../../../../src/renderer/services/SurfaceWorker.ts) accepts complete JSON frames up to 262,144 UTF-16 code units. It coalesces pending readings to the newest revision and never queues a click for a future frame. The adapter acknowledges a click even when React keeps the same state.

## Verification

- AC1 — In packaged Electron, `trialCheck.mjs` toggled the filter by mouse, Enter and Space. Focus stayed on the button, the badge was unchanged and there were no extra reads or selections.
- AC2 — `plugins/github/tests/build.test.ts` ran two independent Workers against reordered props. `PluginSurfaceWorker.test.tsx` verifies fresh mounts, coalescing and stale events. Recreating the React root on refresh lost the filter in the test.
- AC3 — `PluginSurfaceWorker.test.tsx` rejects swapped references, other slots, relabeled controls and fake child content. In a two-view Electron trial an unsolicited navigation message opened nothing and the next authorized click opened only PR 17.
- AC4 — The same renderer suite rejects mixed buttons, duplicate or dangling events, malformed trees and oversized frames. It verifies that the Worker and its URL are retired and only the current fallback remains actionable.
- AC5 — `genUi.test.tsx` covers server JSX. `GenUiTool.test.ts` checks chat correction. `MessageGenUi.test.tsx` and `find.test.ts` verify that saved content stays readable, its source stays unchanged and copying or exporting it restores neither Worker code nor action bindings.
