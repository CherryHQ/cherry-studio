# Agent Note: Completion-state colors under the cherry brand

Status: proposed

English | [中文](2026-12-10-state-completion-colors.zh.md)

## Problem

[#26278](https://github.com/CherryHQ/cherry-studio/pull/26278) changed the default brand color from green `#00b96b` to Muted Cherry `#ba4b61` (OKLCH hue 11°), close to the error color (`--cs-error-base`, red at hue 25° light / 22° dark). Several places were written while the brand was green and still use `primary` to mean a positive completion state, so those states now read as errors with the default theme. The request is tracked in [Issue #26612](https://github.com/CherryHQ/cherry-studio/issues/26612), whose captures show each place.

The issue's captures were taken with the Muted Cherry brand palette selected as the primary color. The current frozen default preference (`ui.theme_user.color_primary`, `preferenceSchemas.ts`) is green `#00b96b` again, so a reproduction on the default preference starts green and does not show the bug. The trigger is the cherry primary (the historical or user-chosen Muted Cherry palette); implementation verification must set that primary explicitly and reproduce each named surface under it, not rely on the default.

On current main (`30d312e4c2`), four places still carry the problem:

1. **Settings → Dependencies, tool cards**: an installed tool's icon tile is `bg-primary/10 text-primary` (`EnvironmentDependencies.tsx`), pale pink behind cherry-recolored brand marks. The tile uses the primary branch only in the grid layout that the MCP install route (`/settings/mcp/mcp-install`) renders; the default list layout stays muted and is not affected.
2. **Agent transcript, AskUserQuestion card**: the answered box is `border-primary/30 bg-primary/10` with `text-primary` icon and answer (`AskUserQuestionCard.tsx`), structurally identical to error alerts such as `SetupErrorMessage`.
3. **Workflow tool, script copy button**: the copied check is `text-primary` inside a `Button` (`WorkflowTool.tsx`).
4. **MCP npx search results**: the installed check is `text-primary` inside a `Button` (`NpxSearch.tsx`).

Places 3 and 4 do not render cherry today: `[&_.lucide:not(.lucide-custom)]:text-current` in `button.tsx` compiles at specificity (0,3,0) and outranks `text-primary` (0,1,0), so the checks take the button text color. The intended state color never applies; whatever color is chosen must actually reach the icon.

A fifth place from the issue, **Settings → Local Models**, no longer uses `primary`: the ready card now renders a muted capability icon and a secondary "Ready" badge. This Spec keeps it that way and guards the regression.

The states already carry hue-free cues (version/source badges and an Install action on Dependencies, the Ready badge on Local Models, the check icon and answered label on the card, the icon swap plus tooltip and accessible name on the copy and installed buttons), so WCAG 2.2 SC 1.4.1 is met without hue. What remains is the hue itself: completion states should not share the near-error brand color.

## Proposal

Four surfaces move from `primary` to the **success feedback family** (`--cs-success-*`, exposed as `text-success`, `bg-success-subtle`, `border-success-border`):

1. Dependencies: an installed tool's tile uses `bg-success-subtle text-success`; a tool that is not installed keeps `bg-muted text-muted-foreground`.
2. AskUserQuestion answered box: `border-success-border bg-success-subtle`, with the check icon in `text-success` and the answer text in `text-success-subtle-foreground` (the token the catalog pairs with `bg-success-subtle`; `text-success` on that background is about 2.19:1 in light mode and fails for normal text, so the answer text must use the subtle pairing and meet 4.5:1 in both themes).
3. Workflow copy button and npx search installed button: the check icon carries `lucide-custom text-success` inside `Button`, which is the contract the shared Button documents for an explicit Lucide colour (`packages/ui/README.md`), so no `!important` and no page-level SVG override is needed. Any replacement or loading icon that needs the same non-inherited colour follows the same pattern.

Local Models is a separate guard, not a recolored surface: it keeps its current neutral treatment, and a regression guard asserts that `LocalModelsSection.tsx` does not reintroduce `primary` for the ready state.

State colors decouple from the brand color: a user-chosen `--app-user-font-family`-style custom primary never recolors completion states, and a future brand change cannot regress them again.

## Alternatives considered

- **Keep `primary` for completion states.** Rejected: with the Muted Cherry default they read as errors; that is the bug.
- **Render all four states in muted/neutral colors.** Rejected: the completion signal disappears entirely; the green-brand era had a distinct positive state color and the success family restores exactly one.
- **Use the info (blue) family.** Rejected: info reads as in-progress or hint, not as a finished state; the check-icon semantics are success.
- **Introduce a new dedicated completion token set.** Deferred: the success family already ships with light/dark variants used by `alert` and `toast`; a new family duplicates it for no semantic gain.
- **Fix only the specificity leak and leave `text-primary`.** Rejected: it would make the two checks visibly cherry, spreading the near-error color to two more places.

## Acceptance criteria

- AC1 — On the MCP install grid (`/settings/mcp/mcp-install`, grid layout), an installed tool's tile renders in the success family (`bg-success-subtle text-success`) and a not-installed tool in `bg-muted text-muted-foreground`, in light and dark themes; the default list layout is unchanged (verification: renderer)
- AC2 — The AskUserQuestion answered box renders `border-success-border bg-success-subtle` with a `text-success` icon and `text-success-subtle-foreground` answer text, and no `primary` class remains on the answered box; the answer text contrast is checked at 4.5:1 or higher against `bg-success-subtle` in both light and dark themes (verification: unit, plus contrast check)
- AC3 — The Workflow copy button's copied check and the npx search installed check render `lucide-custom text-success` inside `Button`, and the change adds no `!important` and no page-level SVG override; a computed-style probe confirms the icon resolves to the success foreground and a source check confirms the contract classes are present (verification: renderer)
- AC4 — `LocalModelsSection.tsx` contains no `primary` reference for the ready state (verification: unit)
- AC5 — Under emulated protanopia, each of the four recolored surfaces (Dependencies installed tile, AskUserQuestion answered box, Workflow copied check, npx installed check) still identifies its state without hue (badge, label, icon swap, or disabled action as today), and the Local Models ready state keeps its neutral treatment and Ready badge (verification: Electron)
- AC6 — The Spec note and its Chinese pair pass the docs gate (verification: docs gate)

## Risks

- **Success and error do not separate under protanopia either.** Accepted: the hue-free cues that already ship carry the state there, and AC5 guards them.
- **Custom primary themes.** Users who set a custom brand color keep it; completion states stay success-green by design. That decoupling is the point of this Spec, and the implementation PR notes it in its captures.
- **Dark-theme contrast.** The success family's dark variants already meet contrast in `alert` and `toast`; the implementation PR verifies the answered box and tiles against the same tokens in both themes.
- **Scope creep into other `primary` state usages.** This Spec covers the four places above plus the Local Models guard. Other `primary`-as-state usages the issue lists as related stay out of scope and can follow as their own notes.
