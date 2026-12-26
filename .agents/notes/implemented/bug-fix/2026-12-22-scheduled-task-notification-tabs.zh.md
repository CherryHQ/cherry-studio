# Agent Note: 激活通知时复用定时任务标签页

Status: implemented

[English](2026-12-22-scheduled-task-notification-tabs.md) | 中文

## Problem

通知打开 `/settings/scheduled-tasks/<taskId>`，设置页的导航逻辑可能占用无关标签页。路由重定向到 `/app/scheduled-tasks` 后，再次点击通知时，按完整 URL 匹配就找不到该标签页了。

## Decision

保留通知发送端的 URL。渲染进程先于设置页处理旧版详情链接，仅当 `taskId` 和可选的 `runId` 均匹配时才聚焦固定标签页。否则，优先复用当前活动的未固定任务标签页，其次复用首个符合条件的标签页，包括休眠的旧版详情页和索引页。没有可复用的标签页时，打开普通标签页。

## Alternatives considered

发送规范 URL 会使通知与普通运行记录链接无法区分。等待路由重定向会漏掉尚未挂载路由的休眠标签页。

## Consequences

经此处分派的所有旧版详情链接都遵循同一复用规则。规范链接保留原有导航行为。由于改写固定标签页会持久化新目标，其他目标可以在固定标签页旁另开标签页。

## Verification

- Regression — `useMainWindowNavigation.test.tsx` 检查重复激活、切换任务和运行记录、保护固定标签页、复用休眠标签页以及普通规范链接的导航行为。
