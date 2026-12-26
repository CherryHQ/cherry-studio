# Agent Note: Windows Quick Assistant hide hands focus back with blur plus hide

Status: implemented

English | [中文](2026-11-04-quick-assistant-windows-focus.zh.md)

## Problem

On Windows, hiding the Quick Assistant panel with its global shortcut left keyboard focus with Cherry Studio instead of returning it to the previously foreground application. The user had to click the other app or press Alt+Tab before typing worked again (issue #23292).

`hideQuickAssistant()` used `setOpacity(0)` plus `minimize()` on Windows. That trick was copied from `MainWindowService.minimizeToTrayOnWindows()` (PR #16277), where it works for normal overlapped windows. The Quick Assistant window is `alwaysOnTop` plus `skipTaskbar: true` plus `minimizable: false` (`windowRegistry.ts`, `WindowType.QuickAssistant`), and for that tool-window class `minimize()` does not reliably hand activation back. It also left the window minimized at opacity 0, so the next toggle had to recover it through the show path instead of a plain show. (In the pinned Electron 45.2.2, a minimized window reports `isVisible() == false` — `NativeWindowViews::IsVisible()` returns `visible && !IsMinimized()` on Windows.)

## Decision

Windows hide is now `setOpacity(0)`, then `setAlwaysOnTop(false)`, then `blur()` when focused, then `hide()`. The demotion is load-bearing: Chromium's `HWNDMessageHandler::Deactivate` walks `GW_HWNDNEXT` within the source window's own z-order band, so blurring while still topmost can only reach another topmost window (or none/the taskbar), never the previous ordinary, non-topmost application. Demoting first (`HWND_NOTOPMOST`) places the quick window at the top of the normal band, directly above that previous app, so the activation walk lands on it; `blur()` then releases activation, `hide()` removes the tool window, and opacity keeps the transition visually clean. The registry's `reapplyAlwaysOnTop` quirk re-promotes the window on the next `show()`, and `proceedShow()` restores opacity 1.

Supporting changes in `QuickAssistantService.ts`:

- `toggleQuickAssistant()` treats `isVisible() && !isMinimized()` as visible, mirroring `MainWindowService.toggleMainWindow()`. Electron 45 already reports a minimized window as not visible, so this also routes a legacy minimized window to the show/recovery path instead of hiding again.
- `hideQuickAssistant()` early-returns when the window is already hidden (including minimized, per the Electron 45 contract above); the `blur()` re-entrancy through `onBlur` is bounded by the `isFocused()` guard.
- `closeQuickAssistant()` delegates to `hideQuickAssistant()` on Windows only. macOS and Linux keep a plain `hide()` so an explicit settings-initiated close never triggers the macOS `<26` `app.hide()` path from a stale show-time `wasMainWindowFocused` value.
- `onMainVisible` keeps a direct `hide()` because the main window is taking activation itself.
- `proceedShow()` keeps the `show()`-not-`restore()` recovery for legacy minimized windows from pre-fix versions.

macOS hide (`app.hide()` below version 26), Linux hide, pinned blur behavior, and the no-flicker show pipeline are unchanged.

## Alternatives considered

- Keep `minimize()` on Windows: rejected because the alwaysOnTop skipTaskbar tool window does not hand activation back and leaves the window minimized at opacity 0, forcing the next toggle through recovery.
- Blur while staying `alwaysOnTop` (no demotion): rejected because Chromium's activation walk (`GW_HWNDNEXT`) stays inside the topmost band for a topmost source window, so it can activate another topmost window or the taskbar instead of the previous ordinary app — observed upstream as electron/electron#21963.
- Use `restore()` instead of `show()` in `proceedShow()` recovery: rejected because of the known Electron multi-display scale-factor bug the existing comment documents.
- Delegate `closeQuickAssistant()` to `hideQuickAssistant()` on all platforms: rejected because on macOS `<26` a settings-initiated close could call `app.hide()` from a stale `wasMainWindowFocused == false`, hiding the settings window the user is interacting with.
- Add a native `SetForegroundWindow` module: rejected as overkill, consistent with the PR #16277 decision.

## Consequences

Hiding the Quick Assistant on Windows with the shortcut, blur auto-hide, or explicit close returns typing to the previously foreground app with no extra click or Alt+Tab, and the next shortcut press re-shows the panel with no visible flicker. Repeated toggles never leave the panel in a hide-instead-of-show state. Main-window tray behavior, macOS and Linux hide paths, pin behavior, and fullscreen handling are unchanged.

## Verification

- Regression — `pnpm vitest run --project main src/main/services/__tests__/QuickAssistantService.test.ts src/main/services/__tests__/MainWindowService.test.ts src/main/core/window/__tests__/WindowManager.quirks.test.ts --silent`: 3 files / 211 tests pass (12 + 153 + 46), covering Windows demote-before-blur ordering (opacity 0, `setAlwaysOnTop(false)`, `blur()`, `hide()`), skipped blur when already blurred, toggle of a minimized window modelled with the real Electron 45 contract (`isVisible() == false`, `isMinimized() == true`), legacy minimized show recovery without restore, already-hidden no-op, macOS close without app.hide, and the `reapplyAlwaysOnTop` quirk that re-promotes the window on the next show after the Windows hide demotion.
- Fault evidence — removing the `setAlwaysOnTop(false)` demote line from the Windows hide branch makes the demote-before-blur and Windows close tests fail (2 failed); restoring it makes them pass (2 passed).
- Regression — `pnpm exec oxlint src/main/services/QuickAssistantService.ts src/main/services/__tests__/QuickAssistantService.test.ts src/main/core/window/windowRegistry.ts --deny-warnings`: clean. `pnpm exec oxfmt --write` applied to the same files.
- Regression — `pnpm exec tsc --noEmit -p tsconfig.node.json --composite false`: clean.
- Limitation: no interactive Windows desktop was available, so the native focus hand-back itself (including with another visible always-on-top window or the taskbar present) is established from Chromium 156 / Electron 45.2.2 source semantics plus the mocked window-call order above, not from a live GUI run. A reviewer with a Windows desktop should confirm: focus a non-topmost app, summon Quick Assistant, hide it via the shortcut, and check typing resumes in that app without a click or Alt+Tab — repeated with another always-on-top window visible.
