# Agent Note: Confirm quitting with active tasks in the main window

Status: implemented

English | [中文](2026-12-15-in-app-quit-confirmation.zh.md)

## Problem

The native warning ignores the app theme and requires system input. Moving confirmation into the main window makes quitting depend on a renderer that may be hidden, reloading or unavailable.

## Decision

`RuntimeQuitConfirmationService` registers one quit guard. It allows idle quits synchronously. With active tasks it reveals the main window and sends localized copy through `app.quit_confirmation.requested`. `QuitConfirmationHost` renders one `ConfirmDialog` from `@cherrystudio/ui` with initial focus on “Keep running”. The guard accepts `app.quit_confirmation.ack` and `app.quit_confirmation.respond` only from the target window for the current request ID. If the response IPC rejects, the dialog stays open for retry so the guard can still receive a decision.

Window presentation and acknowledgment share a three-second deadline. A rebuilt renderer signals readiness through `navigation.protocol_dispatch_ready` so the service can resend an unacknowledged request. Acknowledgment stops the clock. A repeated quit restores the window and, if already acknowledged, requests a fresh acknowledgment with the same ID to detect a missing host.

Each request settles once and sends `app.quit_confirmation.ended` when possible. Revealing the window can synchronously close it, so the guard checks settlement and window health again before restarting the timer. An old request cannot clear a later one. On presentation failure or renderer loss, `setImmediate` lets the original native `before-quit` stack unwind before `dialog.showMessageBox` runs, avoiding macOS reentrancy even when window creation fails synchronously (#27559/#27570). The service rechecks shutdown and disposal before showing the warning.

## Alternatives considered

A decision timeout interrupts reading. A separate window adds startup work. Using `PopupService` through `popup.confirm` alone gives the guard no presentation acknowledgment or way to dismiss a specific stale prompt on fallback.

## Consequences

Cold window reconstruction can trigger the native warning. Silent host loss after acknowledgment can require another quit attempt. Both dialogs default to keeping tasks running. `Application` still enforces hard quit holds and reissues approved quits.

## Verification

The focused main suite passed 68 tests and the renderer suite passed 13. The Electron smoke test passed once in 9.0 seconds.

- AC1 — `quitConfirmation.test.ts` found one dialog during active generation, captured light and dark screenshots and counted zero native warnings.
- AC2 — `QuitConfirmationHost.test.tsx` covered retry after a rejected response. Electron verified initial focus on “Keep running” and that Escape and initial Enter kept generation running.
- AC3 — `RuntimeQuitConfirmationService.test.ts` verified synchronous idle quit, cancellation and explicit approval. `Application.quitGuards.test.ts` covered hard quit holds.
- AC4 — Electron hid the main window and verified visibility and focus after `app.quit()`. Windows and Linux focus still need desktop verification.
- AC5 — Service tests verified one fallback on missing acknowledgment or renderer loss and unlimited deliberation after acknowledgment. Closing during a repeated quit left no timer and the next prompt still accepted approval.
- AC6 — Playwright cancelled twice, requested quit again, clicked “Interrupt and quit” and observed exit code 0. Native macOS tray, Dock and ⌘Q entry points still need manual verification.
