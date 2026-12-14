# Agent Note: macOS 原生退出重入

Status: implemented

[English](2026-12-13-macos-native-quit-reentrancy.md) | 中文

## Problem

在 macOS 上，任务运行中选「Interrupt and quit」、且这次退出由原生入口发起时，应用不会真正退出。该问题用 SIGTERM 复现，⌘Q 与 Dock 退出项走同一条路径：所有窗口都关闭了，进程仍在，日志停在 `Quitting application...`，`will-quit` 处理器与 `shutdown()` 都没有执行。

## Decision

`Application.finishQuitGuards()` 在 guard 批准后，用 `setImmediate` 把重新发起的 quit 推迟到下一个 macrotask，而 `quitGuardsPassed = true` 仍然同步置位。没有加入平台分支，也没有加入新状态。

根因是重入：guard 的答案可能在 Electron 原生 `before-quit` 栈内 resolve，因此同步重入的嵌套 quit 会被外层 `Browser::Quit()` 回写的 `is_quitting_ = false` 覆盖。最后一个窗口关闭于是走 `window-all-closed` 而非 `will-quit`，退出链无法完成。

## Alternatives considered

- 在 `window-all-closed` 里再补踢一次 quit，需要新状态与平台分支，而且只治症状。
- 绕过 quit 链直接 `shutdown()` 再 `app.exit(0)`，会丢掉窗口关闭语义，也贴近强制退出的红线。
- 给对话框的答案人为加延迟，只保护单个 guard，并且 #27556 会改掉这个时序。

## Consequences

从批准到真正退出之间现在多一个 event loop tick。两个对照路径不变：托盘的 JS 退出，以及答案在后续 task 到达的退出。推迟窗口内如果再来一次原生 quit，由 `quit()` 既有的 re-kick 分支处理。

## Verification

- Regression — `node node_modules/vitest/vitest.mjs run --project main src/main/core/application/__tests__/Application.quitGuards.test.ts src/main/core/application/__tests__/Application.shutdown.test.ts src/main/core/application/__tests__/Application.bootstrap.test.ts src/main/services/__tests__/RuntimeQuitConfirmationService.test.ts` 通过 4 个文件 37 个用例；新增的 `native quit reentrancy model` 用例模拟 Electron 的嵌套 quit 赋值，因此同步重入的 quit 无法完成退出。
- Regression — fault evidence：把 `finishQuitGuards()` 里推迟的 re-quit 回退成同步的 `this.quit()` 后，只有新增的重入用例失败（退出未完成），后续 task 到达答案与托盘路径仍然通过。
- Regression — 真实 Electron 45.2.2 上的探针 harness（仓库之外的一个最小 `main.js`）：同步重入在窗口关闭后只出现 `window-all-closed`，进程 3 秒后仍存活；推迟重入出现 `will-quit` 并以退出码 0 结束；guard 在后续 task 回答以退出码 0 结束；从 JS 发起 quit 以退出码 0 结束。
- Regression — 本分支作为真实应用（macOS，`electron-vite build` 产物，Electron 45.2.2，临时把 guard 强制到「有任务运行」分支并把对话框自动答为 Interrupt and quit；该插桩仅用于取证、不在本 diff 内）：旧的同步重入在 `SIGTERM` 后日志只有 `Quitting application...`，31 秒后进程仍存活；推迟重入的日志继续出现 `Shutting down...` 与 `Shutdown complete (10.656ms)`，进程退出码 0。
