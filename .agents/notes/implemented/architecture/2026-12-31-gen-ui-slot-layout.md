# Agent Note: Host layout constraints for GenUI in plugin slots

Status: implemented

English | [中文](2026-12-31-gen-ui-slot-layout.zh.md)

For host-rendered Overview rows (`summaryRow`) and placement-decoupled named Workers, see [Structured plugin surface rows and placement-decoupled named Workers](2027-01-01-plugin-surface-rows-and-named-workers.md).

## Problem

A user narrows the session sidebar, opens Overview and inspects a change. The branch name must fit its badge. The comparison base can shorten, but the user still needs the totals and the menu. Opening that menu must reveal the full action labels. A plugin author should be able to compose these views in TSX without knowing the width of the sidebar or the font metrics on the user's machine.

## Current behavior and evidence

The [badge validator](../../../../src/shared/utils/pluginSurfaces.ts) bounds the document and permits up to 48 characters per text node. In the [worktree regression](https://github.com/CherryHQ/cherry-studio/pull/31379/artifacts/1), two valid labels needed 32 and 64 px inside a 16 px badge. The [badge adapter](../../../../src/renderer/components/plugins/PluginSurface.tsx) now selects `badge` to keep a label on one line even when its author omits `truncate`.

The [session row](../../../../src/renderer/pages/agents/components/sessions/SessionItem.tsx) shares one line between project, time, model and [plugin badges](../../../../src/renderer/components/plugins/AgentSessionSidebarBadgeSlots.tsx). In the original example, the badge's 112 px maximum width left 88 px for text after 8 px of padding, a 12 px icon and a 4 px gap. The adjacent items affected whether the next badge fit in the row. With a 200 px sidebar the old row needed 186 px in 135.5 px of available space.

[Overview](../../../../src/renderer/components/plugins/AgentOverviewSlots.tsx) mounts both headers and summaries. Git uses [an inline summary](../../../../plugins/vcs/src/server/changesSummary.tsx) with two hit targets. GitHub uses [a dynamic header](../../../../plugins/github/src/server/surfaces.tsx) for Create PR and a summary for a list. Both documents pass through [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) with `embedded`. That flag controls form presentation. It cannot decide whether a control should wrap.

The [Server SDK](../../../../packages/plugin-sdk/tests/genUi.test.tsx), [Worker SDK](../../../../packages/plugin-sdk/tests/boundary/worker.consumer.tsx) and [document schema](../../../../packages/gen-ui-protocol/tests/layout.test.ts) already reject raw `className` and `style`. The host used to set the badge and hint widths in different adapters. The shared renderer now owns both sizing decisions.

## Bounded context and domain model

| Concept | Identity and lifetime | Responsibility |
| --- | --- | --- |
| Slot | A registered placement in the host | Determines where a contribution appears and the space it receives alongside siblings. |
| Document | The approved fallback for a reading or the validated projection of a current Worker frame | Describes content, hierarchy and layout preferences using the [existing vocabulary](./2026-12-30-gen-ui-layout-composition.md). |
| Layout | A host choice for one mounted view | Determines how that view fits its container. Two mounts of one reading can have different constraints. |
| Badge action | Optional binding for the current contribution and session | Lets the host activate the whole badge. Its content remains a read-only projection. |

## Ownership and boundaries

The host slot adapter chooses a layout from the presentation it mounts. The [renderer](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx) resolves its constraints once and shares them through the existing [GenUiContext](../../../../packages/ui/src/components/composites/gen-ui/context.ts). Shared controls apply them within the actual container. The plugin chooses order, grouping, emphasis and which text should yield space first.

The [content protocol](./2026-12-28-gen-ui-content-protocol.md) owns document validity. [Slot interactions](./2026-12-31-plugin-slot-interactions.md) own demand, fields and action bindings. An isolated WebView controls its page layout. The host sizes its viewport. A GenUI summary shown in a panel before navigation still follows the host layout rules.

## Invariants

1. Apply host constraints first, then valid plugin preferences, then component defaults. Preserve all preferences that fit. Keep the original values, reading order and accessible names.
2. Apply the same constraints to the static document and every accepted frame in a mount. Presentation never grants permission, changes an action reference or turns a read-only node into a control.
3. Reflow preserves mount identity, focus, drafts, local filters and pending operations. A width change alone causes no read, Worker message, frame request, command or navigation.
4. Keep each hit target and focus indicator reachable. A tooltip belongs to its trigger. An adjacent menu never activates the primary action.
5. The same badge layout supports a passive label and the contents of one host control. Neither truncation nor a text fallback can create, replace or revive a binding.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  S[Host placement] --> L[Choose layout for this mount]
  R[Server reading] --> F[Validated fallback]
  F -->|Dynamic header only| L
  R -->|Display props| W[Approved Worker]
  W --> V{Current mount and revision?}
  V -->|No| X[Ignore late frame]
  V -->|Yes| A{Valid frame?}
  A -->|Yes| D[Displayed document]
  A -->|No| B[Retire Worker handlers]
  B --> F
  F -->|Initial, static or recovering| D
  L --> P[Plugin GenUI entry]
  D --> P
  P -->|Document and host layout| H[GenUI renderer]
  H --> U[Resolve constraints in layout.ts]
  U -->|GenUiContext| N[Shared controls]
  C[Container size and theme] --> N
  N -->|Reflow on resize| N
  N -->|Read-only badge content| E[Host badge]
  K[Current slot binding] -->|Optional host action| E
  N -->|Open overlay| O[Overlay body uses flow]
  O -->|Dismiss| T[Restore focus to a current control]
```

Discard late frames before layout. If validation rejects the current frame, retire that frame's handlers and restore the current approved fallback. Invalid optional badge content falls back to the host label. A valid view that runs out of room reflows locally. Keep validation errors and command feedback readable outside the constrained row.

## Falsifiable assumptions and revisit conditions

Container sizing and existing layout hints should suffice without a Worker round trip. Revisit this assumption if a real task requires different content at narrow and wide widths and local reflow cannot keep the task usable. A clipped menu, an extra query on resize or a reset draft fails the design.

## Alternatives considered

Requiring every author to remember `truncate` repeats the worktree failure. One rule per slot would conflate Git's Changes row with GitHub's list. A second layout tree or a width feed to the Worker would duplicate browser layout and introduce synchronization on resize.

## Decision

The renderer accepts the optional host prop `layout?: 'badge' | 'inline' | 'flow'`. It defaults to `flow`. `embedded` and `interactive` remain independent. The host chooses the mode at the mount boundary. The [component registry](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx) stays independent of plugin IDs and slot names.

| Layout | Host selection | Behavior |
| --- | --- | --- |
| `badge` | Session sidebar badge content, including the plain label fallback | Keep one line. Reserve the icon and compact spacing. Truncate text with an ellipsis in the remaining space. Use the full `badge.label` for the accessible name and hover title. |
| `inline` | A `summaryInline` row or an Overview header presented as a shortcut with a single approved root `Button` | Keep the row together while it fits. Reserve controls and icons. Shrink flexible text before fixed values. Keep the primary action separate from the menu. |
| `flow` | Default for regular summaries, other dynamic headers, forms, lists and overlay bodies | Allow wrapping and natural height within the available width. Honor explicit text limits and bounded scroll areas. |

### One entry for plugin documents

The stateless `SurfaceGenUi` entry in [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) renders badges, setup status, summaries, headers and hints. It accepts hint data and forwards each supported prop by name. Subscriptions and Workers stay with the caller. Extra props have no effect.

Keep the layout rules in [layout.ts](../../../../packages/ui/src/components/composites/gen-ui/layout.ts). Resolve wrapping, shrink priority, truncation and icon sizing there. The registry applies the results without branching on the mode, slot or plugin. The host can size the outer row and overlay. It cannot restyle GenUI descendants through CSS selectors. The badge mode owns its intrinsic width. The shared overlay limits hint width. A WebView keeps its own page CSS.

The [import rules](../../../../scripts/lint/import-boundaries.mjs) and [boundary tests](../../../../scripts/lint/__tests__/plugin-isolation-boundary.test.ts) limit direct `GenUiRenderer` use to the plugin entry and the existing [chat](../../../../src/renderer/components/chat/messages/tools/genUi/MessageGenUi.tsx) and [settings](../../../../src/renderer/pages/settings/GenUiSettings.tsx) consumers in production renderer code. The diagnostic points to the plugin entry. `GenUiIcon` remains usable independently. The [Electron trial](../../../../scripts/official-plugins/trialCheck.mjs) compares the same document across plugin identities to catch unintended styles inherited from a parent.

### Sidebar badges

The host allocates width across siblings before GenUI fits each label. Reserve space for icons and controls, then shrink longer labels first. This keeps a short PR number visible beside a long worktree name without assigning priorities by plugin ID. Keep the focus indicator inside the visible row. The plugin can show a PR icon and number while keeping check status in the full label. The renderer adds no status decoration.

If the slot supplies a current action, the host provides a single hit target and keyboard focus stop around the content. Without a binding the badge is passive. Keep `badge.content` free of actions in both cases. Never infer a destination from a PR number, icon, tone or label. The interaction contract owns target validation and navigation. The optional handler stays inside the host.

### Overview and overlays

A fixed `header.route` stays a native shortcut. A regular summary stays in `flow` even when a filter leaves one item. Identify a dynamic shortcut from the approved fallback, never from a transient Worker frame. The existing `summaryInline` property continues to control the section wrapper and its optional hint.

For example, Git marks its comparison base with `grow`, `basis="fill"` and `truncate`, and marks the totals with `shrink={false}`. The renderer can allocate the remaining width to the base without knowing what the numbers mean. In a valid `inline` row, a plugin's `wrap` preference yields to the single-line constraint while the controls fit. An invalid badge tree still fails validation before layout.

When `inline` would clip a control or obscure required values, let the smallest affected group use `flow`. Keep controls intact and in order. Allow long button labels to wrap when necessary. Preserve the same control identities. Do not move actions into a generated menu. Menu and popover triggers keep their parent's constraints. Their bodies and hover previews start in `flow` within the host overlay bounds. Dismissal returns focus to the surviving trigger or a safe control in the same view.

## Compatibility and migration

1. The host replaces `singleLine` with `layout="badge"`. The existing badge allowlist and text fallback still apply. Omitting the layout preserves ordinary rendering, including chat, streaming and replay.
2. Server TSX, Worker TSX and installed packages continue to work without rebuilding. The SDK, manifest, IPC and permissions stay unchanged. Layout choices, CSS and pixel dimensions stay in the host.
3. The same Git and GitHub packages ran on both hosts. The existing owners of [slot placement](./2026-12-28-plugin-host-extensions.md), document composition and interaction checks retain their responsibilities.

## Consequences

The sidebar can give most of a long project's label to a neighboring PR number. At the narrowest widths the folder icon may be all that remains of the project. The full label stays available on hover. Larger type or longer translations can make Overview taller. Reflow leaves the controls mounted and preserves their focus order. A parent stylesheet can still reach the document, so the packaged trial compares rendered dimensions in addition to checking imports.

## Verification

- AC1 — The renderer layout tests and the Electron trial mount the same text in two views. The badge elides on one line while the flow view wraps. Resizing one leaves the other view and the input intact.
- AC2 — At a 200 px sidebar width, the trial measured 136 px of content in a 135.5 px row after rounding, down from 186 px. The row stayed 16 px tall. Both #42 and #31103 fit next to the long worktree name. The badge tests cover invalid optional content and the accessible label.
- AC3 — In a 280 px Overview, English and Chinese comparison labels shortened before the totals or menu. Hover and keyboard focus opened the breakdown on the primary action. The menu worked independently and activating the row opened one native diff.
- AC4 — During nine width changes between 88 and 280 px in Electron, a wrapping row kept its actions in order. Overlay text wrapped, dismissal returned focus and resizing fired no actions.
- AC5 — A static shortcut, an accepted Worker frame and the restored fallback each measured 133 × 24 px in Electron. A late frame could not revive the old action. Renderer tests cover multi-row headers and filtered lists.
- AC6 — `PluginSurfaceWorker.test.tsx` and `PluginSurface.test.tsx` exercise field edits, filtering and pending commands across resize. Drafts, focus and feedback survived without additional reads, messages or submissions.
- AC7 — Chat, replay, embedded form, protocol and SDK tests passed with the existing document and Worker message formats.
- AC8 — Identical Git and GitHub packages before and after the change showed the host summary and opened one independently styled WebView on selection. These packages use dynamic entries. An isolated fixed shortcut fixture and `PluginSurfaceSlots.test.tsx` checked the original panel ID and header route.
- AC9 — `PluginSurface.test.tsx` verified zero tab stops on a passive badge and one on a bound badge. Click, Enter and Space each invoked only the binding once. Fallback preserved its name and removing the binding left no button.
- AC10 — `plugin-isolation-boundary.test.ts` rejected direct, aliased and namespace imports, pointed to the shared entry and allowed the independent icon, existing consumers and page styles.
- AC11 — Type checking rejected `className`, `style` and a raw `actionHint`. The renderer tests confirmed extra props cannot restyle the root or replace the hint. A badge or setup status alone started no Worker.
- AC12 — The packaged trial compared the shared renderer with two plugin IDs at 280 and 120 px. All three produced one line, a 16 px icon and identical button bounds. A temporary 6 px parent offset made the check fail.
