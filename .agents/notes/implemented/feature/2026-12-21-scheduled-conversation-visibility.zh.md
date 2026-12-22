# Agent Note: 定时任务会话的可见性

Status: implemented

[English](2026-12-21-scheduled-conversation-visibility.md) | 中文

## Problem

例行报告挤占工作页的会话列表。打开报告还会让用户离开运行记录。

## Decision

本决策调整[后台运行](../../implemented/feature/2026-12-05-scheduled-task-background-runs.md)中的列表和导航规则，执行和保留策略不变。工作页默认隐藏关联定时任务的会话，包括手动绑定的会话。用户可组合来源、状态和工作区筛选。定时任务在中间区域打开同一会话，并保留任务列表。

## Alternatives considered

区分自动创建和手动绑定需要追踪来源。统一分类后，一个开关即可找回所有关联会话。跳转到工作页会中断浏览运行列表。

## Consequences

原本可见的绑定会话可能从工作页消失。启用定时任务来源即可恢复显示。长回复可能将报告标记推到视口外。

## Verification

- AC1 — `AgentSessionVisibility.test.ts` 和 `sessionListHelpers.test.ts` 覆盖执行记录可见性和组合筛选。Electron 中启用来源后显示了绑定会话。
- AC2 — `ScheduledTasksPage.test.tsx` 覆盖页内打开和返回。Electron 在同一标签页投递了报告并回答追问。
