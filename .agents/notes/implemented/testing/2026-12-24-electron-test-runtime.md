# Agent Note: Run product tests on Electron's bundled Node

Status: implemented

English | [中文](2026-12-24-electron-test-runtime.zh.md)

## Problem

Tests ran on the system Node 26.15.1 (V8 14.6), while the app runs on Electron 45.8.2 (Node 24.24.0, V8 15.6). An API that only exists in Node 26 could pass tests and fail in the app. The older V8 also caused false failures: `Temporal` formatted a Chinese date differently from the app.

## Decision

Vitest stays on the system Node, like the other development tools. The custom pool in `tests/electronPool` extends Vitest's fork worker and starts each product test file on Electron with `ELECTRON_RUN_AS_NODE`. Commands do not change.

- Messages travel as JSON through `seroval`. Electron's V8 writes a newer structured-clone format than Node 26 reads, so Vitest's default encoding fails.
- `process.execPath` in a worker points at the system Node. Without `ELECTRON_RUN_AS_NODE` in its environment, a child process on Electron opens as an app and shows error dialogs.
- `scripts` and `docs-content-mapper` stay on the system Node because they test development tools. `remote-transport` stays there because its tests stand in for the mobile client and need ChaCha20-Poly1305, which Electron's crypto lacks.
- On Linux, the files listed in `tests/electronPool/linuxSharpTests.json` run on the system Node in the `main-sharp` project. `sharp` bundles a glib that clashes with the one Electron loads, and decoding an image kills the worker ([#20485](https://github.com/CherryHQ/cherry-studio/issues/20485)).

## Alternatives considered

- Running all of Vitest on Electron needs a wrapper for every command, breaks direct `vitest` calls, and moves the tool tests off the system Node.
- Moving the system Node back to 24 aligns the Node APIs but not V8, and Node 24 has no `Temporal` by default.
- Skipping the `sharp` tests on Linux keeps more files on Electron. CI runs the main tests only on Linux, so image handling would have no CI coverage.

## Consequences

- Tests exercise Electron's Node without a browser window. They do not replace checks in the running app.
- Projects that used worker threads now use processes. One local sample of 38 renderer files went from 6.0 s to 7.5 s.
- The pool sets a private field of Vitest's `ForksPoolWorker`, so a Vitest upgrade can break it.
- Child processes that tests start, and package-level `vitest.config.ts` files, still use the system Node.
- CI does not catch the `sharp` crash until #20485 is fixed. That fix should delete `linuxSharpTests.json` and the `main-sharp` project.

## Verification

- Regression — `tests/helpers/__tests__/testRuntime.test.ts`: fails when product tests leave Electron's Node, or when `process.execPath` starts Electron as an app.
- Regression — `scripts/__tests__/validationPlan.test.ts`: fails when the CI main group stops selecting `main*`, which would drop `main-sharp` on Linux.
