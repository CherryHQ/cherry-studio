# Agent Note: 统一官方插件的首发契约

Status: implemented

[English](2026-12-28-official-plugin-contract-v1.md) | 中文

[在线更新决策](../architecture/2026-12-29-official-plugin-online-updates.md)接受同一主版本内兼容的 Schema 标签。服务端入口、显式插槽和离线校验要求保持不变。

## 问题

过去，生成的示例能打包，安装器却会拒绝它的入口。宿主还会为服务端自动添加未声明的面板。首发时需要统一入口格式，由插件明确声明展示位置。

## 当前行为与证据

在 `26f0e0cdee7a` 上，示例使用 `native.ui`，托管 MCP 声明也能打包，安装入口会拒绝两者。声明 SDK `^1.0.0` 的 Worker 即使在 SDK 1.3 上也会失败。旧式摘要配合路由会生成 `page` 面板。2026-12-28，公开分发仓库的目录分支为空，没有 Schema 标签，两个插件也没有公开的 npm 包。最新已发布的桌面版没有安装入口。下次发版前，开发版与它共用版本号。

## 限界上下文与领域模型

发布记录把插件 ID、包版本和归档字节绑定在一起。扩展 Schema 描述归档内容。宿主 SDK 与桌面版本范围决定哪些宿主可以使用它。运行中的服务端为本次激活声明展示位置。Worker 可以更新现有位置中的内容。

## 所有权与边界

[分发](../architecture/2026-12-18-official-plugin-distribution-and-server.md)负责包结构与来源验证。[Worker 准入](../architecture/2026-12-27-plugin-slot-web-worker.md)负责插槽校验。[宿主扩展](../architecture/2026-12-28-plugin-host-extensions.md)负责展示位置。[Git](../architecture/2026-12-28-git-official-package.md)负责仓库操作。这里只调整各自首发前的版本和格式决策。

## 不变量

CLI 与宿主使用同一套离线清单校验。检查包时绝不执行其中的代码。目录签名、完整性、撤销、用户确认、更新恢复与[社区预览隔离](../architecture/2026-12-26-community-plugin-distribution.md)仍各自独立生效。

## 生命周期、失败与恢复

打包时拒绝不支持的声明。兼容的宿主在安装前验证签名发布记录，启用后按显式声明发布插槽。插槽没有 Worker 时继续展示已校验的 GenUI 降级内容。入口无效则拒绝准入。作者重新构建未发布的样包，无需迁移用户数据。

## 可证伪假设与重新评估条件

发布前再次检查公开标签、目录和 npm 包身份。如果发现已有发布物，保留原字节与版本，先评审兼容性再调整契约。

## 考虑过的替代方案

只降低清单中的版本要求仍会留下 Worker 的额外限制和过时示例。保留隐式展示位置会让作者需要理解两套默认行为。

## 决策

官方 v1 扩展要求服务端入口，拒绝 `native.ui` 和托管 MCP 声明。可选的 Worker 使用同一份 Schema，必须声明 `ui.worker` 标记、协议版本 1、插槽 ID 和对应入口。签名摘要包含该标记，标记本身不授予宿主操作权限。服务端分别声明 `panel` 和 `launchpad`，两者共用[一个页面入口](2026-12-30-official-plugin-page-entry.md)。

## 兼容与迁移

两个未发布包均从 `1.0.0` 起步，要求 SDK `^1.0.0`，沿用原有桌面版本范围。隔离试跑使用仓库版本号。只有具备安装器的宿主才会判断这些范围。私有 SDK 包版本、上游 Agent Plugins 1.1.0 Schema、社区包检查、工作树与缓存保持不变。

## 后果

在插槽中使用 `label` 或使用 `routes` 表的开发样包需要改用 `labelKey` 并明确声明展示位置。通过结构校验的示例仍需有效的服务端导出、已签名的目录记录和用户批准。页面样式保留在 WebView 内。

## 验证

- AC1 — `verifyOfficialRelease` 在 SDK 1.0.0 和仓库版本下接受本地签名的 Git、GitHub 和带 Worker 的 GitHub 包，拒绝 SDK 0.9.0、SDK 2.0.0 和桌面版 3.0.0。
- AC2 — `schemas.test.ts` 和 `package.test.ts` 校验生成的服务端示例，拒绝官方包的 UI 入口和托管声明。`community.test.ts` 覆盖社区包只读预览。
- AC3 — 清单和归档测试拒绝不匹配的 Worker 标记、路径和协议。`PluginManagerService.test.ts` 验证降级展示和已验签归档的激活。
- AC4 — `SurfacePublication.test.ts` 拒绝隐式展示声明，允许摘要独立展示。`PluginSurfaceSlots.test.tsx` 验证标题互相独立。[隔离试跑](../../../../scripts/official-plugins/trial.sh)安装了 Git 和 GitHub，操作两者的控件并在重启后恢复会话。
