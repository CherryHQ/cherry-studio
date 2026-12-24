# Agent Note: 定时任务会话的可见性

Status: implemented

[English](2026-12-21-scheduled-conversation-visibility.md) | 中文

## Problem

例行报告挤占工作页的会话列表。打开报告还会让用户离开运行记录。

## Decision

本决策调整[后台运行](../../implemented/feature/2026-12-05-scheduled-task-background-runs.md)中的列表和导航规则，执行和保留策略不变。工作页默认隐藏仅收到过任务报告的会话。任务当前绑定的会话按自身来源照常显示。用户可组合来源、状态和工作区筛选。定时任务在中间区域打开同一会话，并保留任务列表。

## Alternatives considered

最初的版本连绑定会话也一并隐藏。让智能体创建任务会绑定当前会话，于是正在使用的会话从工作页消失。区分自动创建和手动绑定需要追踪来源，而绑定标记无需新增数据。跳转到工作页会中断浏览运行列表。

## Consequences

收到过报告的会话在解除绑定后会从工作页消失，即使它由用户创建。启用定时任务来源即可恢复显示。长回复可能将报告标记推到视口外。

## Verification

- AC1 — `AgentSessionVisibility.test.ts` 和 `sessionListHelpers.test.ts` 覆盖执行记录可见性、绑定变化和组合筛选。
- AC2 — `ScheduledTasksPage.test.tsx` 覆盖页内打开和返回。Electron 在同一标签页投递了报告并回答追问。
