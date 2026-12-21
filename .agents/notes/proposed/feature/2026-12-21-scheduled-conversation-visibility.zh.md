# Agent Note: 定时任务会话的可见性

Status: proposed

[English](2026-12-21-scheduled-conversation-visibility.md) | 中文

## Problem

例行报告挤占工作页的会话列表。打开报告还会让用户离开运行记录。

## Proposal

本决策调整[后台运行](../../implemented/feature/2026-12-05-scheduled-task-background-runs.md)中的列表和导航规则，执行和保留策略不变。工作页默认隐藏关联定时任务的会话，包括手动绑定的会话。用户可组合来源、状态和工作区筛选。定时任务在中间区域打开同一会话，并保留任务列表。

## Alternatives considered

区分自动创建和手动绑定需要追踪来源。统一分类后，一个开关即可找回所有关联会话。跳转到工作页会中断浏览运行列表。

## Acceptance criteria

- AC1 — 用户可以显示定时任务会话并组合筛选，后台执行记录始终隐藏（验证：单元测试、渲染进程和 Electron）
- AC2 — 用户可在定时任务页打开报告、追问并返回列表，全程无需切换标签页（验证：渲染进程和 Electron）

## Risks

原本可见的绑定会话可能从工作页消失。启用定时任务来源即可恢复显示。长回复可能将报告标记推到视口外。
