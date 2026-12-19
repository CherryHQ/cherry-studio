# Agent Note: 手机遥控电脑独立应用

Status: proposed

[English](2026-12-14-phone-remote-app.md) | 中文

## Problem

用手机遥控电脑目前只能从“设置 › 设备互联”（`/settings/device-connections`）进入。不打开该设置分组的用户不会知道桌面端可以由移动端控制，而跨网络的“Cherry 远程控制”中继是订阅功能，其转化依赖这一发现路径。“设备互联”这个名称描述的是底层连接，而不是用户想要的结果。

功能负责人在 2026-12-14 的 CherryIN 产品会议后决定：将该功能作为独立应用放入侧栏和启动台，改用面向结果的名称，同时保留设置入口。

## Proposal

### 名称

- 使用同一个翻译键 `deviceConnections.title` 命名所有位置：侧栏和启动台标签、设置菜单项、页面标题和标签页标题。
- 其取值改为 手机遥控电脑（zh-CN）、手機遙控電腦（zh-TW）和 “Phone Remote”（en-US），全部 18 个渲染进程语言都使用对应的简短译名。
- 指代移动端自身界面的文案（例如 `deviceConnections.pairing.hint`）保留移动端标签，因为移动端仍在使用该名称。
- 设置路由、`deviceConnections.*` 键命名空间和 `settings.device_connections.step` 缓存键保持原名，使链接、翻译和引导进度继续有效。

### 应用入口与共享面板

- 新增内置应用 `phone_remote`，路由为 `/app/phone-remote`，注册方式与统一网关应用一致：侧栏应用定义、侧栏收藏项、标签键、`MonitorSmartphone` 侧栏和标签页图标（含实心激活图标）、路由标题、已知导航路由、导航工具标签、生成的路由树和生成的 Cherry Assistant 产品清单。
- 启动台显示“手机遥控电脑”图块，使用基于 `MonitorSmartphone` 造型的独立资源 `launchpad-phone-remote.svg`；点击打开该应用，并可像其他应用图块一样固定或取消固定。
- 将当前设置页实现移入共享组件目录 `src/renderer/components/DeviceConnectionsPanel/`。新页面 `src/renderer/pages/phoneRemote/PhoneRemotePage.tsx` 和现有的 `DeviceConnectionsSettings` 页面都渲染该面板。页面之间互不导入，界面也不重复实现。
- 两个入口读写同一个持久化的 `settings.device_connections.step`，因此引导进度共享。
- 设置菜单项仍位于“自动化”分组，路由为 `/settings/device-connections`，使用 `MonitorSmartphone` 图标和新名称。

### 默认固定与升级

- 新安装：通过 data-classify 源定义和 `pnpm data:generate`，将 `phone_remote` 追加到默认 `ui.sidebar_shortcut` 末尾。
- 现有用户：run-on-change 填充器 `phone-remote-shortcut` 使用手动版本 `1`，注册在 `ScheduledTasksShortcutSeeder` 之后，只向已存储的 `ui.sidebar_shortcut` 末尾追加一次该快捷方式。它不改动其他项及其顺序；条目已存在或偏好行尚不存在时（随后由默认值生效）不做任何事；填充日志阻止其再次运行，因此用户取消固定后不会被重新加入。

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

## Acceptance criteria

- AC1 — `/app/phone-remote` 在应用视图中以“手机遥控电脑”标题渲染共享的设备连接面板，`/settings/device-connections` 渲染同一面板；两个入口共享 `settings.device_connections.step` 引导步骤 (verification: renderer)
- AC2 — 启动台显示使用独立图标资源的“手机遥控电脑”图块并打开 `/app/phone-remote`；`core.app` 侧栏快捷方式将 `phone_remote` 解析到该路由并使用共享标签，侧栏和标签页使用 `MonitorSmartphone` 图标 (verification: renderer)
- AC3 — 侧栏和启动台标签、设置菜单项、页面标题和标签页标题使用同一个 `deviceConnections.title` 键，显示为 手机遥控电脑、手機遙控電腦 和 Phone Remote，并在全部 18 个渲染进程语言中翻译；指向移动端界面的配对提示保持不变 (verification: renderer + i18n gate)
- AC4 — 新安装的默认 `ui.sidebar_shortcut` 在现有默认项之后包含“手机遥控电脑”快捷方式 (verification: unit)
- AC5 — 升级时填充器只追加一次“手机遥控电脑”快捷方式，不重排其他项；已固定的条目保持原位；用户取消固定后不会被重新加入 (verification: unit with the setupTestDatabase helper)
- AC6 — 设置菜单在“自动化”分组中保留位于 `/settings/device-connections` 的“手机遥控电脑”入口，`/app/phone-remote` 是助手链接和生成的 Cherry Assistant 清单可识别的导航路由 (verification: renderer + unit + generator check)

## Risks

- 为现有用户固定新条目是可见变化；它被追加到末尾、只应用一次且可以移除。
- 较长的译名可能在启动台图块上被截断；译名保持简短的名词形式。
- 在移动端采用新名称之前，桌面端名称与移动端“设备互联”界面不同；配对提示保留移动端标签，确保操作指引准确。
- 应用标签页和设置标签页可能同时挂载面板；每个实例保留各自的内存配对状态，同时共享持久化偏好和引导步骤。
