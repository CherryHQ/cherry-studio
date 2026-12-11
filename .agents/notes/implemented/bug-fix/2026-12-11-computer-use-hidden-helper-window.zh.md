# Agent Note: 在 Computer Use 观察中拒绝隐藏的 1x1 辅助窗口

Status: implemented

[English](2026-12-11-computer-use-hidden-helper-window.md) | 中文

## Problem

在 Windows 上，Computer Use 可能绑定到 `explorer.exe` 的隐藏辅助窗口，而不是可见的文件夹窗口（#26501）：无标题窗口、单个位于 `x=0, y=0, width=1, height=1` 的空 `Pane`，以及 1x1 截图。即使已打开可见的资源管理器窗口，该绑定在重启后和新的 Automation REPL 会话中仍然重复出现，导致文件夹任务始终无法开始。System Doctor 的截图/无障碍/原生检查均通过，因此不是权限问题。原生后端按进程只枚举一个窗口，可能选中辅助窗口而非文件夹视图。

## Decision

在 Cherry Studio 侧 fail closed，返回 `TARGET_UNAVAILABLE` 且 `effect: none`。`src/main/services/computerUseSnapshotGuard.ts` 检测无标题窗口配合 1x1 截图或单个空 1x1 窗格（AX-only 的初始绑定没有截图），覆盖 #26501 的完整形态。`ComputerUseService.getAppState()` 对每次观察都做断言；`ComputerAutomationSession` 做防御性二次断言，初始观察失败时保留 `none` 而不是强制改为 `possible`，即使 AX 树仍可用，只要截图为 1x1 就禁用坐标输入。有标题且树丰富的窗口若仅截图为 1x1，仍视为可用的 AX 捕获 artifact。畸形快照透传给既有处理。Skill 文档现已说明：无标题 1x1 表面不是可用目标。

## Alternatives considered

仅等待上游 SDK 枚举修复，会让当前绑定继续静默不可用；将其作为长期修复（枚举所有顶层窗口、优先文件夹视图、无可用窗口时明确报错），Cherry 先在本地 fail closed。若把 1x1 表面透传并仅告警，模型仍会点击 1x1 目标而无法导航。若把所有 1x1 截图都视为辅助窗口，即使是有标题的丰富窗口，也会在瞬时截图异常时不必要地阻断 AX 操作；因此仅在该场景下关闭坐标输入。

## Consequences

辅助窗口绑定现返回 `Bound to a hidden helper window ... (untitled 1x1 surface)` 且 `effect: none`，指导模型打开或聚焦可见窗口后重新观察，而不是操作 1x1 表面。仅截图为 1x1 的有标题丰富窗口保留 AX 访问，但 `clickAt`/`drag` 需要新的更大截图。按设计，重试同一辅助绑定不可能成功。

## Verification

- Regression — `src/main/services/__tests__/computerUseSnapshotGuard.test.ts`：检测无标题 1x1 窗格加 1x1 截图、检测无截图的 AX-only 辅助窗口、有标题丰富树加 1x1 截图时保留 AX，并接受正常窗口。
- Regression — `src/main/services/__tests__/ComputerUseService.helperWindow.test.ts`：`getAppState` 以 `TARGET_UNAVAILABLE`/`none` 拒绝辅助窗口，`getApp` 初始绑定保留 `none`，丰富窗口截图为 1x1 时禁用坐标输入。
- Tests — `pnpm vitest run --project main` 运行 `computerUseSnapshotGuard`、`ComputerUseService.helperWindow`、`ComputerUseService.approval`、`ComputerUseService.control` 与 `ComputerAutomationSession`（50 条），全部通过。
- Checks — 变更文件的 `pnpm exec oxlint --deny-warnings` 与 `pnpm exec oxfmt --check`，以及 `pnpm docs:check-notes`，全部通过。
