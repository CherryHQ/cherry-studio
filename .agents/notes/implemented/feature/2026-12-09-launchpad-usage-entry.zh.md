# Agent Note: 从启动台访问用量统计

Status: implemented

[English](2026-12-09-launchpad-usage-entry.md) | 中文

## Problem

用量统计仅存在于「设置 › 用量」中，入口较深且无法固定。需要追踪 token、请求与成本用量的用户，希望能从启动台和侧栏快速直达。

## Decision

启动台包含可通过现有侧栏快捷方式机制固定的 `usage` 图块，打开 `/app/usage`。`/app/usage` 渲染与「设置 › 用量」相同的 `UsageSettings` 组件，设置路由保持不变。图块与标题复用既有 `settings.usage.title` 翻译，因此不新增文案键，也不改动用量记录、聚合、IPC 和数据表。部分被取代：启动台不再显示用量图块，「设置 › 用量」重新回到设置菜单，`/app/usage` 只为已有的侧栏固定保留 —— 见[用量改由设置进入，不再提供启动台图块](2026-12-21-usage-settings-entry.md)。

## Alternatives considered

复制用量页面会让两处副本产生分叉。常驻侧栏入口或重排设置分区会在用户未选择的情况下增加持久导航界面。自动固定、一次性引导或新增翻译键，会为现有快捷方式机制已提供的行为增加机制或本地化工作。

## Consequences

用量概览、图表与明细在两个入口渲染一致。标签页标题、导航白名单以及助手发起的路由都会像其它应用路由一样识别 `/app/usage`。固定与取消固定沿用现有侧栏快捷方式存储；「设置 › 用量」保持不变。

## Verification

- AC1 — 已被取代：src/renderer/pages/launchpad/__tests__/LaunchpadPage.test.tsx 现在检查用量图块重新出现。
- AC2 — src/renderer/components/app/sidebarShortcuts/__tests__/providers.test.tsx: 检查 `settings.usage.title` 标签错误或 `/app/usage` 缺少激活态。
- AC3 — src/renderer/utils/__tests__/routeTitle.test.ts: 检查 `/app/usage` 缺少路由标题或未被识别为顶层路由。
- AC4 — tests/e2e/smoke/settingsUsage.test.ts: 覆盖已有侧栏固定入口打开用量页。
- AC5 — tests/e2e/smoke/settingsUsage.test.ts: 记录用量页的浅色与深色截图。
