# Agent Note: 桌面端的「移动端」独立入口

Status: implemented

[English](2026-12-14-phone-remote-app.md) | 中文

## Problem

此前，要用手机远程控制电脑，只能从“设置 › 设备互联”（`/settings/device-connections`）进入。不打开该设置分组的用户不会知道桌面端可以由移动端控制，而跨网络的“Cherry 远程控制”中继是订阅功能，其转化依赖这一发现路径。“设备互联”这个名称描述的是底层连接，而不是用户想要的结果。

功能负责人在 2026-12-14 的 CherryIN 产品会议后决定：将该功能作为独立应用放入侧栏和启动台，改用面向结果的名称，同时保留设置入口。

## Decision

### 名称

- 使用同一个翻译键 `deviceConnections.title` 命名所有位置：侧栏和启动台标签、设置菜单项、页面标题和标签页标题。
- 当前名称为“移动端”（zh-CN）、“行動版”（zh-TW）和“Mobile”（en-US），全部 18 个渲染进程语言都使用简短译名。
- 指代移动端自身界面的文案（例如 `deviceConnections.pairing.hint`）保留移动端标签，因为移动端仍在使用该名称。
- 设置路由、`deviceConnections.*` 键命名空间和 `settings.device_connections.step` 缓存键保持原名，使链接、翻译和引导进度继续有效。

### 应用入口与共享面板

- 内置应用 `phone_remote` 打开 `/app/phone-remote`，注册方式与统一网关应用一致：侧栏应用定义、侧栏收藏项、标签键、`MonitorSmartphone` 侧栏和标签页图标（含实心激活图标）、路由标题、已知导航路由、导航工具标签、生成的路由树和生成的 Cherry Assistant 产品清单。
- 启动台显示“移动端”图块，使用基于 `MonitorSmartphone` 造型的独立资源 `launchpad-phone-remote.svg`；点击打开该应用，并可像其他应用图块一样固定或取消固定。
- 面板位于 `src/renderer/components/DeviceConnectionsPanel/`。应用页 `src/renderer/pages/phoneRemote/PhoneRemotePage.tsx` 和设置路由 `src/renderer/routes/settings/device-connections.tsx` 都渲染该面板；原设置页目录已移除，页面之间互不导入，界面也不重复实现。面板共用的样式常量 `settingsSelectContentClassName` 移至 `components/settingsLayoutStyles.ts`，并由设置样式重新导出。
- 两个入口读写同一个持久化的 `settings.device_connections.step`，因此引导进度共享。
- 每个已挂载的面板实例使用各自的 DOM id（`useId()`），因此一个实例中的保存按钮不会提交另一个实例的表单或其未保存的中继、端点草稿。

### 单一配对槽位

主进程只保存一个邀请和至多一个待确认的认领，创建邀请会同时替换两者。应用标签页、设置标签页和独立窗口都可能挂载面板，且外壳会用 React Activity 让隐藏的标签页保持挂载，因此面板明确体现这一槽位：

- 面板只在用户开始扫码或点击“刷新二维码”时创建邀请。隐藏面板会结束其扫码，因此再次显示时回到空闲状态，不会创建邀请。
- `RemoteAccessService.createInvitation()` 广播带有新邀请 id 的 `api_gateway.remote.invitation_created`。每个可见面板刷新其待确认认领；显示其他邀请的面板丢弃其二维码，显示 `deviceConnections.pairing.replaced`（“二维码已在其他标签页或窗口中重新生成”）和“刷新二维码”按钮。
- 设置菜单项仍位于显示为“效率”（Efficiency，键 `settings.menuGroups.automation`）的分组，路由为 `/settings/device-connections`，使用 `MonitorSmartphone` 图标和新名称。

### 默认固定与升级

[侧边栏默认只固定核心入口](2026-12-22-sidebar-default-core-entries.md) 已于 2026-12-22 取代本小节：新安装不再固定 `phone_remote`，移除了 `PhoneRemoteShortcutSeeder`，并由 `PhoneRemoteShortcutRemovalSeeder` 从现有侧边栏中移除一次该入口。以下条目记录首次发布时的行为。

- 新安装：`phone_remote` 是默认 `ui.sidebar_shortcut` 的最后一项，定义在 data-classify 源定义中并由 `pnpm data:generate` 生成。
- 现有用户：run-on-change 填充器 `phone-remote-shortcut`（`PhoneRemoteShortcutSeeder`，手动版本 `1`）注册在 `ScheduledTasksShortcutSeeder` 之后，只向已存储的 `ui.sidebar_shortcut` 末尾追加一次该快捷方式。它不改动其他项及其顺序；已存在 `core.app` 的 `phone_remote` 快捷方式或偏好行尚不存在时（随后由默认值生效）不做任何事；填充日志阻止其再次运行，因此用户取消固定后不会被重新加入。

## Alternatives considered

| 备选方案 | 未采用原因 |
| --- | --- |
| 在工作首页顶部放置胶囊入口（Qoder 风格） | 功能负责人已放弃：只在一个页面可见，会与输入框争夺注意力，且无法像其他应用一样固定或排序 |
| 只重命名设置页 | 功能仍在设置中两层深处，无法改善发现 |
| 只为新安装默认固定（仅 bootstrap 填充器或仅修改默认值） | 现有用户——已配对手机、最可能使用中继的主要人群——永远看不到入口；偏好填充器只插入缺失的键，单改默认值对他们无效 |
| 每次启动都重新加入快捷方式 | 会推翻用户取消固定的决定 |
| 在固定位置插入快捷方式 | 会移动用户已有的条目；追加到末尾能保持原有顺序 |
| 复制面板，或在应用页中导入设置页 | 复制会产生分叉；跨页面导入破坏渲染进程边界 |
| 重命名设置路由、键命名空间和缓存键 | 会破坏已有链接并重置引导进度，却没有用户可见的收益 |

## Consequences

- 在 `phone-remote-shortcut` 填充器移除前已运行过它的现有用户，侧栏末尾曾出现一次 `phone_remote` 快捷方式；2026-12-22 的移除填充器随后会将其移除一次。
- 在移动端采用新名称之前，桌面端名称与移动端“设备互联”界面不同；桌面端配对提示保留移动端标签，确保操作指引准确。
- 移动端应用（`CherryHQ/cherry-studio-app`）仍提示用户在电脑上打开“设备互联”。在该仓库的后续改动更新这段文案之前，这些用户可以通过未变的设置位置和 `MonitorSmartphone` 图标或侧栏找到入口。
- 在一个面板中开始扫码会使其他所有面板的二维码失效；其他面板显示已替换状态，而不是静默失效的二维码。从显示二维码的标签页切走再切回后，需要重新开始扫码。
- 开发参考 `docs/dev/references/api-gateway/README.md` 和 `docs/website/content/` 下的公开指南已描述新名称和入口；公开指南中的截图仍显示旧标题。
- 同一变更移除 `.agents/notes/implemented/feature/2026-12-14-phone-remote-app.{md,zh.md,i18n.yaml}`。

## Verification

- AC1 — `pnpm test:renderer src/renderer/pages/phoneRemote/__tests__/PhoneRemotePage.test.tsx src/renderer/routes/settings/__tests__/device-connections.test.tsx src/renderer/components/DeviceConnectionsPanel/__tests__/DeviceConnectionsPanel.test.tsx`：检查应用页缺少共享面板，以及引导步骤未通过 `settings.device_connections.step` 共享。
- AC2 — `pnpm test:renderer src/renderer/pages/launchpad/__tests__/LaunchpadPage.test.tsx src/renderer/components/app/sidebarShortcuts/__tests__/providers.test.tsx src/renderer/components/layout/__tests__/TabIcon.test.tsx`：检查图块资源缺失或被复用、目标地址错误、快捷方式无法解析、激活图标被填成楔形以及标签页图标不一致。
- AC3 — `pnpm test:renderer src/renderer/utils/__tests__/routeTitle.test.ts src/renderer/pages/settings/__tests__/SettingsPage.test.tsx`，以及 `pnpm i18n:check`、`pnpm i18n:unused:check` 和 `pnpm i18n:hardcoded:strict`：检查标签页标题未注册、设置菜单项未显示“移动端”以及语言不完整。
- AC4 — `pnpm test:shared src/shared/data/preference/__tests__/preferenceSchemas.test.ts`：在 [侧边栏默认只固定核心入口](2026-12-22-sidebar-default-core-entries.md) 移除该默认值之前，检查新安装默认值缺少“移动端”快捷方式。
- AC5 — 在 [侧边栏默认只固定核心入口](2026-12-22-sidebar-default-core-entries.md) 移除该填充器及其测试之前，`phoneRemoteShortcutSeeder.test.ts` 检查重排、重复已有固定项、创建缺失的偏好行以及取消固定后重新加入。
- AC6 — `pnpm test:renderer src/renderer/components/chat/messages/markdown/__tests__/Link.test.tsx src/renderer/pages/settings/__tests__/SettingsPage.test.tsx`，以及 `pnpm build:builtin-knowledge:check`：检查助手链接把 `/app/phone-remote` 当作文件打开、设置入口缺失以及 Cherry Assistant 清单过期。
- AC7 — `pnpm test:main src/main/services/remoteAccess/__tests__/RemoteAccessService.test.ts` 和 `pnpm test:renderer src/renderer/components/DeviceConnectionsPanel/__tests__/DeviceConnectionsPanel.test.tsx`：检查缺少 `invitation_created` 广播、面板保留已被替换的二维码、面板再次显示时创建邀请，以及保存中继时提交了另一个实例的草稿。
