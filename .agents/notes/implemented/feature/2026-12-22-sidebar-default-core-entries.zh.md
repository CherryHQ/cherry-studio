# Agent Note: 侧边栏默认只固定核心入口

Status: implemented

[English](2026-12-22-sidebar-default-core-entries.md) | 中文

## Problem

默认 `ui.sidebar_shortcut` 已增加到八个内置应用：工作、对话、定时任务、翻译、绘画、知识库、扩展和手机遥控电脑。其中三个还有 run-on-change 追加填充器（`scheduled-tasks-shortcut`、`extensions-shortcut`、`phone-remote-shortcut`），会向已存储的侧边栏补入一次对应入口。2.2.10 UI 评审要求精简侧边栏，产品负责人于 2026-12-22 决定新安装只固定核心入口。

## Decision

- 新安装的默认 `ui.sidebar_shortcut` 依次为 `agents`、`assistants`、`translate`、`paintings`。来源是 data-classify 目标定义，由 `pnpm data:generate` 生成 `preferenceSchemas.ts`。
- `scheduled_tasks`、`knowledge`、`marketplace` 和 `phone_remote` 仍是 `SIDEBAR_APP_DEFINITIONS` 中的内置应用。它们可以从启动台打开，也可以通过启动台的右键菜单固定。
- 从注册表中移除 `ScheduledTasksShortcutSeeder`、`ExtensionsShortcutSeeder` 和 `PhoneRemoteShortcutSeeder`，并删除其文件和测试。它们在 `PreferenceSeeder` 创建偏好行之前运行，因此在全新数据库上本来就不做任何事。它们剩下的唯一作用是向已存储的侧边栏追加入口。
- 不新增任何移除入口的填充器。无论已存储的 `ui.sidebar_shortcut` 是否包含这四个应用，本次变更都不会改写它。

本决策部分取代 [手机遥控电脑独立应用](2026-12-14-phone-remote-app.md)、[统一扩展中心](../../proposed/feature/2026-12-13-extensions-center.md) 和 [定时任务页面](../../proposed/feature/2026-10-31-scheduled-tasks-page.md) 中关于默认固定和升级的决策。这些笔记的其他决策不变。

## Alternatives considered

| 方案 | 未采用原因 |
| --- | --- |
| 只修改默认值，保留追加填充器 | 它们对新安装不起作用，但仍会向尚未运行过它们的侧边栏追加入口，与本决策相悖 |
| 为所有用户添加移除填充器 | 本决策只针对新安装；现有用户已经选择或保留了自己的固定项，改写已存储的侧边栏会覆盖这一选择 |
| 从 `SIDEBAR_APP_DEFINITIONS` 移除这些应用 | 这些应用仍需可用、可固定；只改变默认固定项 |

## Consequences

- 新安装显示四个核心入口和启动台。定时任务、知识库、扩展和手机遥控电脑从启动台打开。
- 现有侧边栏保留已存储的顺序和入口，包括已移除填充器补入的入口。它们的 `seed:*` 日志行仍留在 `app_state` 中，但不再被读取。
- 从早于某个填充器的版本升级时，不会补入对应入口。这符合本决策。
- 扩展中心 Spotlight 引导以 `[data-ui~="sidebar.extensions"]` 为目标。扩展未固定时引导保持隐藏，用户固定后才可能出现。
- 第一个可见应用仍是 `agents`，因此默认落地路由不变。

## Verification

- Regression — `pnpm test:main src/main/data/db/seeding/__tests__/SeedRunner.test.ts`：在全新数据库上运行两遍全部生产填充器后，必须恰好得到四个核心快捷方式；若生成的默认值仍固定已移除的应用，测试失败。升级时已存储的侧边栏必须保持不变；若重新注册追加填充器，测试失败。
- Regression — `pnpm exec vitest run --project shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`：捕获生成的默认值与四个核心快捷方式不一致的情况。
