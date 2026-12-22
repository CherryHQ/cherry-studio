# Agent Note: 用量改由设置进入，不再提供启动台图块

Status: implemented

[English](2026-12-21-usage-settings-entry.md) | 中文

## Problem

[从启动台访问用量统计](2026-12-09-launchpad-usage-entry.md)在启动台加入了用量图块。之后的外壳改动把「设置 › 用量」作为重复入口从设置菜单移除，启动台图块成了唯一可见入口。功能负责人在 2026-12-21 决定：启动台不显示用量，用量回到设置中。

本 note 部分取代 2026-12-09 的 note，即其中的启动台图块和设置菜单保持不变的部分。共享的 `UsageSettings` 组件、`/app/usage` 及其侧栏快捷方式解析不变。

## Decision

- `getOrderedLaunchpadApps` 通过 `LaunchpadAppId` 类型（去掉 `usage` 的 `SidebarAppId`）跳过 `usage`，即使已保存的 `ui.launchpad.app_order` 仍包含它，图块也不再显示。`reorderLaunchpadApps` 会在下一次保存的顺序中丢弃它。删除图块资源 `launchpad-usage.svg`。
- `usage` 保留在侧栏应用注册表中，因此 `/app/usage`、其标签页标题和用户已有的侧栏固定都继续可用。启动台不再提供新增固定的入口。
- 「设置 › 用量」回到设置菜单的个人分组，位于归档之后，使用原来的 `Activity` 图标。`/settings/usage` 从非菜单分区标题列表中移除。

## Alternatives considered

| 备选方案 | 未采用原因 |
| --- | --- |
| 移除 `/app/usage` 和已有侧栏固定 | 破坏用户已依赖的固定和链接，没有用户可见收益 |
| 只移除启动台图块，不提供设置入口 | 用量将没有可见入口 |
| 已固定到侧栏的应用不在启动台显示 | 不在本次范围内，功能负责人未采纳 |

## Consequences

- 新用户只能从「设置 › 用量」进入用量。
- 已固定用量的用户保留侧栏入口。取消固定后无法再次固定，因为启动台图块是唯一的固定入口。
- 已保存的启动台顺序中若包含 `usage`，会在下一次重排时移除它，其他项不变。

## Verification

- AC1 — `pnpm test:renderer src/renderer/pages/launchpad/__tests__/LaunchpadPage.test.tsx`：检查已保存顺序仍包含用量时图块重新出现。
- AC2 — `pnpm test:renderer src/renderer/pages/settings/__tests__/SettingsPage.test.tsx src/renderer/pages/settings/settingsSearch/__tests__/settingsMenuEdition.test.ts`：检查设置菜单缺少用量，或用量菜单项打开错误路由。
- AC3 — `tests/e2e/smoke/settingsUsage.test.ts`：覆盖设置入口、启动台不显示图块、已有侧栏固定，以及浅色和深色截图。
