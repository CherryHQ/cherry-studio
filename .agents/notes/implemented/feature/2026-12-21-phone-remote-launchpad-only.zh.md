# Agent Note: 手机遥控电脑仅保留启动台入口

Status: implemented

[English](2026-12-21-phone-remote-launchpad-only.md) | 中文

## Problem

[手机遥控电脑独立应用](2026-12-14-phone-remote-app.md)把手机遥控电脑（Phone Remote）加入默认侧栏，在 v2.2.10 中向现有用户的侧栏末尾追加了一次，并在“设置 › 效率”下保留了第二个入口。功能负责人在 2026-12-21 决定：侧栏默认不放手机遥控电脑，设置入口与应用重复。启动台图标是唯一入口。

本 note 部分取代 2026-12-14 的 note，即其中的“默认固定与升级”一节和设置菜单项。名称、共享面板和单一配对槽位不变。

## Decision

- 新安装：默认 `ui.sidebar_shortcut` 不再包含 `phone_remote`。data-classify 源定义删除该项，并由 `pnpm data:generate` 重新生成 schema。
- 现有用户：删除 `PhoneRemoteShortcutSeeder`。run-on-change 填充器 `phone-remote-shortcut-removal`（`PhoneRemoteShortcutRemovalSeeder`，手动版本 `1`）占用它在注册表中的位置。它从已存储的 `ui.sidebar_shortcut` 中移除所有顶层 `core.app`/`phone_remote` 快捷方式，保持其余项的顺序，只在确有移除时写入，偏好行不存在时不做任何事。填充日志保证它只运行一次，之后用户手动固定的入口会保留。
- 保留启动台图标。需要侧栏入口的用户可以通过图标的右键菜单固定。
- 移除设置菜单项。`/settings/device-connections` 保留为重定向到 `/app/phone-remote` 的路由，与 `/settings/plugins` 等已退役的设置路由一致。它继续留在导航白名单、导航工具标签和生成的 Cherry Assistant 清单中，旧链接仍能打开应用。
- `deviceConnections.*` 翻译命名空间和 `settings.device_connections.step` 缓存键保持原名。

## Alternatives considered

| 备选方案 | 未采用原因 |
| --- | --- |
| 保留 v2.2.10 已追加的入口，只停止追加 | 功能负责人选择一次性移除：该入口不是用户自己选择添加的 |
| 只移除旧填充器追加的快捷方式 | 存储的快捷方式没有来源信息，填充器追加的和用户手动固定的无法区分 |
| 删除设置路由 | 会使助手回答、文档和旧说明中的链接失效 |
| 已固定到侧栏的应用不在启动台显示 | 不在本次范围内，功能负责人未采纳 |

## Consequences

- 已升级到 v2.2.10 的用户在本次发布后会失去侧栏中的手机遥控电脑一次，期间手动固定的用户也包括在内。从启动台重新固定后会保留。
- 从 v2.2.9 或更早版本升级的用户和新安装用户不会看到它被固定。
- 手机遥控电脑的可发现性低于 2026-12-14 的决定，启动台图标是唯一可见入口。
- 移动端仍提示用户在电脑上打开“设备互联”。该设置入口已不存在，这些用户需要在启动台找到它。

## Verification

- AC1 — `pnpm test:shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`：检查默认值仍固定 `phone_remote`。
- AC2 — `pnpm test:main src/main/data/db/seeding/seeders/__tests__/phoneRemoteShortcutRemovalSeeder.test.ts`：检查移除时打乱其他项顺序、创建缺失的偏好行或移除首次运行之后才固定的入口。
- AC3 — `pnpm test:renderer src/renderer/routes/settings/__tests__/device-connections.test.tsx src/renderer/pages/settings/__tests__/SettingsPage.test.tsx`：检查设置菜单项仍然存在，以及旧链接没有打开 `/app/phone-remote`。
- AC4 — `pnpm build:builtin-knowledge:check`：检查 Cherry Assistant 清单过期。
- AC5 — `tests/e2e/regression/phases/system.test.ts`（MP-141）从启动台打开手机遥控电脑，`tests/e2e/smoke/phoneRemoteDownloadQrMinWindow.test.ts` 不再依赖设置入口。
