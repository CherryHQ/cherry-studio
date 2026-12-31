# Agent Note: Completion-state colors under the cherry brand

Status: proposed

English | [中文](2026-12-10-state-completion-colors.zh.md)

## Problem

[#26278](https://github.com/CherryHQ/cherry-studio/pull/26278) changed the default brand color from green `#00b96b` to Muted Cherry `#ba4b61` (OKLCH hue 11°), close to the error color (`--cs-error-base`, red at hue 25° light / 22° dark). Several places were written while the brand was green and still use `primary` to mean a positive completion state, so those states now read as errors with the default theme. The request is tracked in [Issue #26612](https://github.com/CherryHQ/cherry-studio/issues/26612), whose captures show each place.

The issue's captures were taken with the Muted Cherry brand palette selected as the primary color. The current frozen default preference (`ui.theme_user.color_primary`, `preferenceSchemas.ts`) is green `#00b96b` again, so a reproduction on the default preference starts green and does not show the bug. The trigger is the cherry primary (the historical or user-chosen Muted Cherry palette); implementation verification must set that primary explicitly and reproduce each named surface under it, not rely on the default.

On current main (`3158e378`), two places still carry the problem:

1. **Agent transcript, AskUserQuestion card**: the answered box is `border-primary/30 bg-primary/10` with `text-primary` icon and answer (`AskUserQuestionCard.tsx`), structurally identical to error alerts such as `SetupErrorMessage`.
2. **Workflow tool, script copy button**: the copied check is `text-primary` inside a `Button` (`WorkflowTool.tsx`).

The Workflow check does not render cherry today: `[&_.lucide:not(.lucide-custom)]:text-current` in `button.tsx` compiles at specificity (0,3,0) and outranks `text-primary` (0,1,0), so the check takes the button text color. The intended state color never applies; whatever color is chosen must actually reach the icon.

Two surfaces an earlier draft of this Spec listed no longer exist on main. The MCP install route (`/settings/mcp/mcp-install`) is now a redirect to `/app/marketplace/mcp` and `NpxSearch.tsx` is gone, so the npx search installed check and the Dependencies grid tile that route rendered are unreachable; the Dependencies tile itself now uses the success family in `EnvironmentDependencies.tsx` ([#27684](https://github.com/CherryHQ/cherry-studio/pull/27684), [#29761](https://github.com/CherryHQ/cherry-studio/pull/29761), [#31215](https://github.com/CherryHQ/cherry-studio/pull/31215)). The Local Models ready state (`LocalModelsSection.tsx`) likewise already renders `text-success` with `text-success-subtle-foreground`, so this Spec keeps it as a regression guard rather than a recolored surface.

The states already carry hue-free cues (the check icon and the answered label on the card, the icon swap plus tooltip and accessible name on the copy button, the Ready badge and capability icon on Local Models), so WCAG 2.2 SC 1.4.1 is met without hue. What remains is the hue itself: completion states should not share the near-error brand color.

## Proposal

Two surfaces move from `primary` to the **success feedback family** (`--cs-success-*`, exposed as `text-success`, `bg-success-subtle`, `border-success-border`):

1. AskUserQuestion answered box: `border-success-border bg-success-subtle`, with the check icon in `text-success` and the answer text in `text-success-subtle-foreground` (the token the catalog pairs with `bg-success-subtle`; `text-success` on that background is about 2.19:1 in light mode and fails for normal text, so the answer text must use the subtle pairing and meet 4.5:1 in both themes).
2. Workflow copy button: the copied check carries `lucide-custom text-success` inside `Button`, which is the contract the shared Button documents for an explicit Lucide colour (`packages/ui/README.md`), so no `!important` and no page-level SVG override is needed. Any replacement or loading icon that needs the same non-inherited colour follows the same pattern.

Local Models is a separate guard, not a recolored surface: it keeps the success treatment it already ships, and a regression guard asserts that `LocalModelsSection.tsx` does not fall back to `primary` for the ready state.

State colors decouple from the brand color: a user-chosen custom primary never recolors completion states, and a future brand change cannot regress them again.

## Alternatives considered

- **Keep `primary` for completion states.** Rejected: with the Muted Cherry default they read as errors; that is the bug.
- **Render both states in muted/neutral colors.** Rejected: the completion signal disappears entirely; the green-brand era had a distinct positive state color and the success family restores exactly one.
- **Use the info (blue) family.** Rejected: info reads as in-progress or hint, not as a finished state; the check-icon semantics are success.
- **Introduce a new dedicated completion token set.** Deferred: the success family already ships with light/dark variants used by `alert` and `toast`; a new family duplicates it for no semantic gain.
- **Fix only the specificity leak and leave `text-primary`.** Rejected: it would make the copy check visibly cherry, spreading the near-error color to another place.
- **Keep the Spec's original four surfaces.** Rejected on the evidence above: two of them no longer render on main, and a Spec whose acceptance criteria cannot be observed on the target branch is not verifiable.

## Acceptance criteria

- AC1 — The AskUserQuestion answered box renders `border-success-border bg-success-subtle` with a `text-success` icon and `text-success-subtle-foreground` answer text, and no `primary` class remains on the answered box; the answer text contrast is checked at 4.5:1 or higher against `bg-success-subtle` in both light and dark themes (verification: unit, plus contrast check)
- AC2 — The Workflow copy button's copied check renders `lucide-custom text-success` inside `Button`, the change adds no `!important` and no page-level SVG override, and a source check confirms the contract classes are present (verification: renderer)
- AC3 — Neither `AskUserQuestionCard.tsx` nor `WorkflowTool.tsx` retains a `primary` completion-state class, and `LocalModelsSection.tsx` keeps its success-family ready treatment with no `primary` fallback (verification: unit)
- AC4 — Under emulated protanopia, both recolored surfaces still identify their state without hue (answered label and check icon on the card, icon swap plus tooltip and accessible name on the copy button), and the Local Models ready state keeps its check icon and success text (verification: Electron)
- AC5 — The Spec note and its Chinese pair pass the docs gate (verification: docs gate)

## Risks

- **Success and error do not separate under protanopia either.** Accepted: the hue-free cues that already ship carry the state there, and AC4 guards them.
- **Custom primary themes.** Users who set a custom brand color keep it; completion states stay success-green by design. That decoupling is the point of this Spec, and the implementation PR notes it in its captures.
- **Dark-theme contrast.** The success family's dark variants already meet contrast in `alert` and `toast`; the implementation PR verifies the answered box against the same tokens in both themes.
- **Scope creep into other `primary` state usages.** This Spec covers the two places above plus the Local Models guard. Other `primary`-as-state usages the issue lists as related stay out of scope and can follow as their own notes.
- **Target-branch drift.** This is the failure that produced this revision: the previous draft named surfaces that a merged refactor had already removed or recolored. Verification must run against the branch being merged into, not a frozen base.
