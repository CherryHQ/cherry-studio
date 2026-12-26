# Agent Note: 侧边栏默认只固定核心入口

Status: implemented

[English](2026-12-22-sidebar-default-core-entries.md) | 中文

## Problem

默认 `ui.sidebar_shortcut` 已增加到八个内置应用：工作、对话、定时任务、翻译、绘画、知识库、扩展和手机遥控电脑。其中三个还有 run-on-change 追加填充器（`scheduled-tasks-shortcut`、`extensions-shortcut`、`phone-remote-shortcut`），会向已存储的侧边栏补入一次对应入口。2.2.10 UI 评审要求精简侧边栏。产品负责人于 2026-12-22 决定：新安装只固定核心入口和扩展，并从现有侧边栏中移除一次“手机遥控电脑”。

## Decision

- 新安装的默认 `ui.sidebar_shortcut` 依次为 `agents`、`assistants`、`translate`、`paintings`、`marketplace`。来源是 data-classify 目标定义，由 `pnpm data:generate` 生成 `preferenceSchemas.ts`。
- `scheduled_tasks`、`knowledge` 和 `phone_remote` 仍是 `SIDEBAR_APP_DEFINITIONS` 中的内置应用。它们可以从启动台打开，也可以通过启动台的右键菜单固定。
- 从注册表中移除 `ScheduledTasksShortcutSeeder` 和 `PhoneRemoteShortcutSeeder`，并删除其文件和测试。它们在 `PreferenceSeeder` 创建偏好行之前运行，因此在全新数据库上本来就不做任何事。它们剩下的唯一作用是向已存储的侧边栏追加入口。
- `ExtensionsShortcutSeeder`（`extensions-shortcut`，版本 `1`）保持不变，因此扩展对现有用户的行为与之前一致：向尚未运行过它的已存储侧边栏追加一次，用户取消固定后保持取消。
- 现有侧边栏移除一次“手机遥控电脑”。run-on-change 填充器 `phone-remote-shortcut-removal`（`PhoneRemoteShortcutRemovalSeeder`，手动版本 `1`）注册在 `PreferenceSeeder` 之后，从已存储的 `ui.sidebar_shortcut` 中过滤掉所有 `core.app` 的 `phone_remote` 项。只有确实移除了内容时才写入，其他项及其顺序保持不变。填充日志阻止它再次运行，因此用户之后重新固定的入口会保留。
- 定时任务和知识库只对新安装生效。现有侧边栏保留这两个入口。

本决策部分取代 [手机遥控电脑独立应用](2026-12-14-phone-remote-app.md) 和 [定时任务页面](../../implemented/feature/2026-10-31-scheduled-tasks-page.md) 中关于默认固定和升级的决策。这些笔记的其他决策不变。

## Alternatives considered

| 方案 | 未采用原因 |
| --- | --- |
| 只修改默认值，保留定时任务和手机遥控电脑的追加填充器 | 它们对新安装不起作用，但仍会向尚未运行过它们的侧边栏追加入口，与本决策相悖 |
| 同时从现有侧边栏移除定时任务和知识库 | 最新版本只把“手机遥控电脑”自动固定给了所有现有用户；产品负责人决定为现有用户保留其他入口 |
| 将扩展也从默认值中移除 | 产品负责人保留扩展的固定，使扩展中心保持易于发现 |
| 只移除 2.2.10 填充器追加的“手机遥控电脑”，保留手动固定 | 已存储的项不记录添加来源；产品负责人接受手动固定也被移除，因为该应用仍在启动台中，可以重新固定 |
| 从 `SIDEBAR_APP_DEFINITIONS` 移除这些应用 | 这些应用仍需可用、可固定；只改变固定项 |

## Consequences

- 新安装显示工作、对话、翻译、绘画和扩展，以及启动台。定时任务、知识库和手机遥控电脑从启动台打开。
- 现有用户的“手机遥控电脑”侧边栏入口会被移除一次，包括手动固定的入口。之后从启动台重新固定的入口在重启后保留。
- 除此之外，现有侧边栏保留已存储的顺序和入口，包括已移除填充器补入的定时任务入口。已移除填充器的 `seed:*` 日志行仍留在 `app_state` 中，但不再被读取。
- 从早于已移除的定时任务或手机遥控电脑追加填充器的版本升级时，不会补入对应入口。这符合本决策。
- 第一个可见应用仍是 `agents`，因此默认落地路由不变。

## Verification

- Regression — `pnpm test:main src/main/data/db/seeding/__tests__/SeedRunner.test.ts`：在全新数据库上运行两遍全部生产填充器后，必须恰好得到五个默认快捷方式；若生成的默认值不一致，测试失败。升级后的侧边栏必须只移除“手机遥控电脑”，并保留之后的重新固定；若取消注册移除填充器、它移除了其他应用或每次启动都重新运行，测试失败。没有扩展的升级侧边栏必须只追加一次扩展；若取消注册 `ExtensionsShortcutSeeder` 或重新注册定时任务追加填充器，测试失败。
- Regression — `pnpm test:main src/main/data/db/seeding/seeders/__tests__/phoneRemoteShortcutRemovalSeeder.test.ts src/main/data/db/seeding/seeders/__tests__/extensionsShortcutSeeder.test.ts`：捕获重排其他项、移除之后的重新固定、重新加入已取消固定的扩展入口以及创建缺失偏好行的情况。
- Regression — `pnpm exec vitest run --project shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`：捕获生成的默认值与五个默认快捷方式不一致的情况。
