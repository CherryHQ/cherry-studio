# Agent Note: Reject hidden 1x1 helper windows in Computer Use observations

Status: implemented

English | [中文](2026-12-11-computer-use-hidden-helper-window.zh.md)

## Problem

On Windows, Computer Use could bind `explorer.exe` to a hidden helper window instead of the visible folder window (#26501): untitled window, one empty `Pane` at `x=0, y=0, width=1, height=1`, and a 1x1 screenshot. The binding repeated after restart and in a new Automation REPL session while a visible Explorer window was open, so the folder task never started. System Doctor passed capture/accessibility/native checks, so this was not a permission failure. The native backend enumerates one window per process, which can select the helper instead of the folder view.

## Decision

Fail closed in Cherry Studio with `TARGET_UNAVAILABLE` and `effect: none`. `src/main/services/computerUseSnapshotGuard.ts` detects an untitled window with a 1x1 screenshot or a single empty 1x1 pane (the AX-only initial bind has no screenshot), including the exact #26501 shape. `ComputerUseService.getAppState()` asserts every observation; `ComputerAutomationSession` re-asserts defensively, preserves the `none` effect on initial-observation failures instead of forcing `possible`, and disables coordinate input when the capture is 1x1 even if the AX tree stays usable. A 1x1 capture on a titled window with a rich tree stays an AX-usable capture artifact. Malformed snapshots fall through to existing handling. Skill docs now state that an untitled 1x1 surface is not a ready target.

## Alternatives considered

Waiting for an upstream SDK enumeration fix alone would leave the current binding silently unusable; kept as the long-term fix (enumerate all top-level windows, prefer folder views, report no actionable window) while Cherry fails closed now. Passing the 1x1 surface through with a warning would still let the model click a 1x1 target and navigate nowhere. Treating every 1x1 capture as a helper, even on titled rich windows, would needlessly block AX actions on transient capture glitches; coordinates alone are gated there.

## Consequences

Helper bindings now report `Bound to a hidden helper window ... (untitled 1x1 surface)` with `effect: none`, directing the model to open or focus a visible window and re-observe instead of acting on the 1x1 surface. Rich titled windows keep AX access when only the capture is 1x1, but `clickAt`/`drag` require a fresh larger screenshot. Retrying the same helper binding cannot succeed by design.

## Verification

- Regression — `src/main/services/__tests__/computerUseSnapshotGuard.test.ts`: detects the untitled 1x1 pane plus 1x1 screenshot, detects the AX-only helper, keeps AX on titled rich trees with 1x1 captures, and accepts normal windows.
- Regression — `src/main/services/__tests__/ComputerUseService.helperWindow.test.ts`: `getAppState` rejects the helper with `TARGET_UNAVAILABLE`/`none`, `getApp` initial binding preserves `none`, and coordinate input is disabled after a 1x1 capture on a rich window.
- Tests — `pnpm vitest run --project main` over `computerUseSnapshotGuard`, `ComputerUseService.helperWindow`, `ComputerUseService.approval`, `ComputerUseService.control`, and `ComputerAutomationSession` (50 tests), all passing.
- Checks — `pnpm exec oxlint --deny-warnings` and `pnpm exec oxfmt --check` on the changed files, plus `pnpm docs:check-notes`, all passing.
