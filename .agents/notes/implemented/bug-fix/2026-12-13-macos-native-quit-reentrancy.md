# Agent Note: macOS native quit reentrancy

Status: implemented

English | [中文](2026-12-13-macos-native-quit-reentrancy.zh.md)

## Problem

On macOS, choosing "Interrupt and quit" while a task was running left the application alive when the quit itself came from a native entry point. The defect was reproduced with SIGTERM, and ⌘Q and the Dock quit item take the same path. Every window closed, the process stayed, the log stopped at `Quitting application...`, and neither the `will-quit` handler nor `shutdown()` ever ran.

## Decision

`Application.finishQuitGuards()` defers the re-issued quit to the next macrotask with `setImmediate` after the guards approve, while `quitGuardsPassed = true` is still set synchronously. No platform branch and no new state were added.

The root cause is reentrancy: a guard answer can resolve inside Electron's native `before-quit` stack, so the synchronously re-entered quit is overwritten when the outer `Browser::Quit()` writes `is_quitting_ = false` back. The last window closing then takes the `window-all-closed` path instead of `will-quit`, and the quit chain never completes.

## Alternatives considered

- Kicking the quit again from `window-all-closed` requires new state and a platform branch, and only treats the symptom.
- Bypassing the quit chain with `shutdown()` plus `app.exit(0)` loses window-close semantics and sits close to the forced-exit line.
- Adding an artificial delay to the dialog answer protects a single guard only, and #27556 will change this timing.

## Consequences

One event loop tick now separates guard approval from the actual exit. The two comparison paths are unchanged: the tray JS exit, and a guard answer that arrives in a later task. A further native quit inside the deferral window is handled by the existing re-kick branch in `quit()`.

## Verification

- Regression — `node node_modules/vitest/vitest.mjs run --project main src/main/core/application/__tests__/Application.quitGuards.test.ts src/main/core/application/__tests__/Application.shutdown.test.ts src/main/core/application/__tests__/Application.bootstrap.test.ts src/main/services/__tests__/RuntimeQuitConfirmationService.test.ts` passes 4 files and 37 cases; the new `native quit reentrancy model` cases model Electron's nested-quit assignment so a synchronous re-quit cannot complete an exit.
- Regression — fault evidence: reverting the deferred re-quit to a synchronous `this.quit()` in `finishQuitGuards()` fails only the new reentrancy case (the exit never completes), while the later-task answer and the tray paths still pass.
- Regression — probe harness on real Electron 45.2.2 (a minimal `main.js` kept outside this repository): a synchronous re-entry logs only `window-all-closed` after the window closes and the process is still alive 3 seconds later; the deferred re-entry logs `will-quit` and exits with code 0; a guard answer in a later task exits with code 0; a quit initiated from JS exits with code 0.
- Regression — this branch as a real application (macOS, `electron-vite build` output, Electron 45.2.2, with the guard temporarily forced into its task-running branch and the dialog auto-answered as Interrupt and quit; that instrumentation only gathered evidence and is not part of this diff): the old synchronous re-entry stops at `Quitting application...` after `SIGTERM` and the process is still alive 31 seconds later, while the deferred re-entry continues with `Shutting down...` and `Shutdown complete (10.656ms)` and exits with code 0.
