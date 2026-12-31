# Agent Note: Host layout constraints for GenUI in plugin slots

Status: proposed

English | [中文](2026-12-31-gen-ui-slot-layout.zh.md)

## Problem

A user narrows the session sidebar, opens Overview and inspects a change. The branch name must fit its badge. The comparison base can shorten, but the user still needs the totals and the menu. Opening that menu must reveal the full action labels. A plugin author should be able to compose these views in TSX without knowing the width of the sidebar or the font metrics on the user's machine.

## Current behavior and evidence

The [badge validator](../../../../src/shared/utils/pluginSurfaces.ts) bounds the document and permits up to 48 characters per text node. In the [worktree regression](https://github.com/CherryHQ/cherry-studio/pull/31379/artifacts/1), two valid labels needed 32 and 64 px inside a 16 px badge. The [badge adapter](../../../../src/renderer/components/plugins/PluginSurface.tsx) now sets `singleLine`. This fixes the clipping even when the plugin omits `truncate`.

The [session row](../../../../src/renderer/pages/agents/components/sessions/SessionItem.tsx) shares one line between project, time, model and [plugin badges](../../../../src/renderer/components/plugins/AgentSessionSidebarBadgeSlots.tsx). The 88 px available for text in the example depends on those siblings. Fitting text inside one badge cannot protect the next badge if the outer row clips it.

[Overview](../../../../src/renderer/components/plugins/AgentOverviewSlots.tsx) mounts both headers and summaries. Git uses [an inline summary](../../../../plugins/vcs/src/server/changesSummary.tsx) with two hit targets. GitHub uses [a dynamic header](../../../../plugins/github/src/server/surfaces.tsx) for Create PR and a summary for a list. Both documents pass through [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) with `embedded`. That flag controls form presentation. It cannot decide whether a control should wrap.

The [Server SDK](../../../../packages/plugin-sdk/tests/genUi.test.tsx), [Worker SDK](../../../../packages/plugin-sdk/tests/boundary/worker.consumer.tsx) and [document schema](../../../../packages/gen-ui-protocol/tests/layout.test.ts) already reject raw `className` and `style`. The host still passes `w-auto` to the badge renderer and `w-44` to the hint renderer. A contributor can change the same width in several places without touching plugin code.

## Bounded context and domain model

| Concept | Identity and lifetime | Responsibility |
| --- | --- | --- |
| Slot | A registered placement in the host | Determines where a contribution appears and the space it receives alongside siblings. |
| Document | The approved fallback for a reading or the validated projection of a current Worker frame | Describes content, hierarchy and layout preferences using the [existing vocabulary](../../implemented/architecture/2026-12-30-gen-ui-layout-composition.md). |
| Layout | A host choice for one mounted view | Determines how that view fits its container. Two mounts of one reading can have different constraints. |
| Badge action | Optional binding for the current contribution and session | Lets the host activate the whole badge. Its content remains a read-only projection. |

## Ownership and boundaries

The host slot adapter chooses a layout from the presentation it mounts. The [renderer](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx) resolves its constraints once and shares them through the existing [GenUiContext](../../../../packages/ui/src/components/composites/gen-ui/context.ts). Shared controls apply them within the actual container. The plugin chooses order, grouping, emphasis and which text should yield space first.

The [content protocol](../../implemented/architecture/2026-12-28-gen-ui-content-protocol.md) owns document validity. [Slot interactions](../../implemented/architecture/2026-12-31-plugin-slot-interactions.md) own demand, fields and action bindings. An isolated WebView controls its page layout. The host sizes its viewport. A GenUI summary shown in a panel before navigation still follows the host layout rules.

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

## Proposal

Replace the renderer's `singleLine` switch with one optional host prop, `layout?: 'badge' | 'inline' | 'flow'`. Default to `flow`. Keep `embedded` and `interactive` independent. Resolve the mode at the mount boundary when the host presentation changes. Keep the [component registry](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx) independent of plugin IDs and slot names.

| Layout | Host selection | Behavior |
| --- | --- | --- |
| `badge` | Session sidebar badge content, including the plain label fallback | Keep one line. Reserve the icon and compact spacing. Truncate text with an ellipsis in the remaining space. Use the full `badge.label` for the accessible name and hover title. |
| `inline` | A `summaryInline` row or an Overview header presented as a shortcut with a single approved root `Button` | Keep the row together while it fits. Reserve controls and icons. Shrink flexible text before fixed values. Keep the primary action separate from the menu. |
| `flow` | Default for regular summaries, other dynamic headers, forms, lists and overlay bodies | Allow wrapping and natural height within the available width. Honor explicit text limits and bounded scroll areas. |

### One entry for plugin documents

Route badges, setup status, summaries, headers and hints through one stateless rendering entry in [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx). Keep subscription and Worker startup outside this entry. Forward only named document, layout, state and interaction inputs. Accept hint content as data. Exclude arbitrary JSX overrides, `className`, `style` and prop spreads into the raw renderer. An extra property supplied through a variable must have no effect.

Keep the layout rules in [layout.ts](../../../../packages/ui/src/components/composites/gen-ui/layout.ts). Resolve wrapping, shrink priority, truncation and icon sizing there. The registry applies the results without branching on the mode, slot or plugin. The host can size the outer row and overlay. It cannot restyle GenUI descendants through CSS selectors. Move the badge's intrinsic width into its mode and the hint width limit into the shared overlay container. A WebView keeps its own page CSS.

Extend the existing [import rules](../../../../scripts/lint/import-boundaries.mjs) and [boundary tests](../../../../scripts/lint/__tests__/plugin-isolation-boundary.test.ts). In production renderer code, limit direct `GenUiRenderer` use to the plugin entry and the existing [chat](../../../../src/renderer/components/chat/messages/tools/genUi/MessageGenUi.tsx) and [settings](../../../../src/renderer/pages/settings/GenUiSettings.tsx) consumers. Point the diagnostic to the plugin entry. Keep `GenUiIcon` usable independently. Test the rendered result for the same document under different plugin identities. An import rule alone cannot detect a parent stylesheet changing a descendant.

### Sidebar badges

The host allocates width across siblings before GenUI fits each label. Reserve space for icons and controls, then shrink longer labels first. This keeps a short PR number visible beside a long worktree name without assigning priorities by plugin ID. Keep the focus indicator inside the visible row. The plugin can show a PR icon and number while keeping check status in the full label. The renderer adds no status decoration.

If the slot supplies a current action, the host provides a single hit target and keyboard focus stop around the content. Without a binding the badge is passive. Keep `badge.content` free of actions in both cases. Never infer a destination from a PR number, icon, tone or label. The interaction contract owns target validation and navigation. This proposal introduces no badge action API.

### Overview and overlays

A fixed `header.route` stays a native shortcut. A regular summary stays in `flow` even when a filter leaves one item. Identify a dynamic shortcut from the approved fallback, never from a transient Worker frame. The existing `summaryInline` property continues to control the section wrapper and its optional hint.

For example, Git marks its comparison base with `grow`, `basis="fill"` and `truncate`, and marks the totals with `shrink={false}`. The renderer can allocate the remaining width to the base without knowing what the numbers mean. In a valid `inline` row, a plugin's `wrap` preference yields to the single-line constraint while the controls fit. An invalid badge tree still fails validation before layout.

When `inline` would clip a control or obscure required values, let the smallest affected group use `flow`. Keep controls intact and in order. Allow long button labels to wrap when necessary. Preserve the same control identities. Do not move actions into a generated menu. Menu and popover triggers keep their parent's constraints. Their bodies and hover previews start in `flow` within the host overlay bounds. Dismissal returns focus to the surviving trigger or a safe control in the same view.

## Compatibility and migration

1. Move the current badge behavior into `layout="badge"` and migrate the host caller in the same change. Keep the existing badge allowlist and text fallback. Omitted layout preserves ordinary rendering, including chat, streaming and replay.
2. Apply the inline rules in the host adapter and renderer. Keep existing Server TSX, Worker TSX and installed packages usable without rebuilding. No layout field, CSS, pixel dimensions or new event crosses the plugin boundary. Keep the existing SDK, manifest, IPC and permission contracts.
3. Validate the same packaged Git and GitHub views before and after the host change. Keep the existing ownership of [slot placement](../../implemented/architecture/2026-12-28-plugin-host-extensions.md), document composition and interaction checks.

## Acceptance criteria

- AC1 — Render the same text without `truncate` in two mounts. It elides in `badge` and wraps in `flow`. Resizing one never changes the other or the source document. (verification: renderer)
- AC2 — Narrow the session sidebar with a project label, a long worktree name and a PR badge present. The worktree name elides, the PR icon and number remain visible, and the row stays one line high. The full label remains accessible. Invalid optional content falls back to text. (verification: Electron)
- AC3 — At a 280 px Overview width in English and Chinese, a long Git comparison base truncates before the totals or menu lose space. Hover and keyboard focus show the breakdown only on the primary action. Clicking it opens the native diff once. The menu remains independently operable. (verification: Electron)
- AC4 — Render an `inline` row with `wrap` enabled. Narrow it until fixed content cannot fit, then widen it. The row stays on one line whenever it fits. Every action stays visible, keyboard reachable and in order. Menu, popover and hint bodies can wrap, focus returns safely, and resizing triggers no action. (verification: Electron)
- AC5 — A static shortcut and its valid Worker replacement use the same layout. Rejecting a current frame restores the fallback with its original binding. A stale frame cannot restore an old control. A multi-row header and a filtered list retain `flow`. (verification: renderer)
- AC6 — Resize while editing a field and while a command is pending. Preserve the draft, focus, filter and pending state. Observe no extra surface read, Worker update or submission. Feedback remains readable. (verification: renderer)
- AC7 — Existing chat and replay fixtures and embedded forms retain their behavior. Serialized documents and Worker messages contain no new layout field. (verification: renderer)
- AC8 — With the same installed packages, a fixed header shortcut still opens its original page. A panel summary follows host constraints before selection. After navigation the WebView retains its own styles. (verification: packaged artifact)
- AC9 — Render the same badge in a passive host and in a host with a bound action. It adds zero and one keyboard focus stops respectively. A click or keyboard activation invokes only the bound action once. Resizing and falling back to text preserve the accessible name. Removing the binding leaves no operable target. (verification: renderer)
- AC10 — A fixture importing `GenUiRenderer` directly or under an alias in a new plugin adapter fails lint with a pointer to the shared entry. The entry, independent icon use, chat, settings and an isolated page stylesheet still pass. (verification: unit)
- AC11 — The shared entry rejects raw styling props at type check. Extra properties supplied at runtime cannot change the root or hint. Rendering only a badge or setup status starts no Worker. (verification: renderer)
- AC12 — Mount one fixture under two plugin IDs in turn. At equal width, theme and text scale, both match the shared renderer in the same mode for line count, icon size and button bounds relative to the container. Repeat at a narrower width. (verification: Electron)

## Risks

Translated labels, font scaling and nested controls can exhaust a row earlier than expected. Exercise real window resizing, enlarged text and keyboard navigation. Keep badge content on one line and check the entire session row for clipping. In Overview, accept extra height before sacrificing access to an action.
