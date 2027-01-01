# Agent Note: 商城发现与安装契约

Status: implemented

[English](2026-11-07-skill-marketplace.md) | 中文

## 问题

用户需要在一个入口发现技能、智能体模板和 MCP 资源。目录条目只是远端元数据，不代表已安装资源，也不授予执行权限。来源显示名不能改变持久化标识或安装目标。

本文补充 #20978 现有实现的契约，供审查使用。不表示功能已发布，也不表示此 Spec 已获批准。上层个人资源库草稿 #21834 保持独立范围。

## 决策

### 发现流程与来源标识

从启动台和侧栏进入商城。资源导航包含全部、技能、智能体和 MCP。总览展示各类资源的预览。智能体目录合并智能体与助手预设；创建时使用现有对话框和本地选项。

| 来源 | 显示名 | 标识与浏览 |
|---|---|---|
| CherryIN | 精选 | 选中来源为 `null`。每页加载 100 个热门技能，校验分页并按 ID 去重。搜索筛选已加载的目录。详情可包含多个技能目录组成的集合。 |
| skills.sh | skills.sh | 来源 ID 为 `skills.sh`。按页浏览累计排名。查询非空时使用该来源的搜索适配器。 |
| claude-plugins.dev | claude-plugins | 保留来源 ID `claude-plugins.dev` 和 `/api/skills` 接口。偏移量按原始响应条目数推进，不按过滤后的数量推进。 |
| 用户订阅 | 用户提供的名称 | 独立保存来源 ID 和规范化 URL。添加来源不会安装其中的条目。 |

CherryIN 冷启动时先展示已返回的分页，仅持久化完整快照。同一分类下来自同一 GitHub 仓库的条目可展开为独立安装包，各自保留原有标识。用户可查看合集成员描述并按路径选择安装。主进程根据压缩包校验选择，保留已有成员。最近一次校验通过的预览可在 60 秒内由同版本安装独占复用，替换、过期或关闭时释放未使用的预览。

外部目录共用卡片、详情和安装状态。缓存键包含来源标识。切换来源时重新挂载目录，避免旧结果和已打开的详情混入新来源。搜索与浏览使用不同请求路径；清空搜索后恢复浏览。加载更多使用目录游标和 ScrollArea 的实际视口。

详情优先展示可用语言的长说明，缺失时回退到摘要。远端包的完整度与本地已安装成员分开处理：刷新后的 ZIP 清单可以未知，但无需重新下载包就能卸载已安装成员。不能把未知总量视为完整安装。

claude-plugins 安装使用 `claude-plugins:owner/repo/directoryPath`；目录取自元数据，不能由技能显示名推断。skills.sh 使用已校验的来源句柄。不支持的来源卡片不能安装。显示名不改写存储的 ID、URL 或句柄。

### 安装与订阅边界

复用现有技能命令和安装校验。读取目录或打开详情不授予执行技能指令的权限。安装技能不会授予智能体新的工具权限。智能体级启用仍由现有技能管理流程负责。

CherryIN JSON 读取拒绝超过 16 MiB 的响应。主进程负责下载包、解压、目录校验和安装。保留归档大小、路径检查及回滚行为，不另建安装器。集合操作保留各成员的成功和失败，不能把失败成员标为已安装。

订阅 URL 接受不含内嵌凭据的 HTTP 或 HTTPS 地址。GitHub URL 会规范化。刷新替换目录数据，不替换已安装文件。移除订阅只移除来源，不会悄悄卸载本地技能。目录数据不可信。URL 可访问不代表发布者或内容安全。

### MCP 管理与布局

MCP 设置保留设置一级导航，直接显示已安装服务器列表和服务器详情，不再显示 MCP 二级菜单。“管理 MCP”打开同一个列表。内置服务发现、外部市场和提供商配置归资源市场所有。“MCP → 更多来源”的提供商卡片在资源市场内打开配置弹窗，复用原有 API Token 存储、提供商缓存、拉取和添加服务器流程。旧的发现页和提供商设置链接跳转到对应的资源市场视图，并打开指定提供商的配置弹窗。旧的 `mcpStandalone` 链接不改变布局。

资源分类和 MCP 来源选择同步更新 URL，使深链接在复用标签页时仍能打开指定视图。提供商添加在请求进行中阻止重复提交；成功后依据已安装服务器列表判断状态，移除服务器后可以再次添加对应候选。失败后允许重试。编辑凭据只清除对应提供商的候选缓存，旧凭据请求的返回不能恢复这些候选。缓存的服务器配置可能含有认证信息，不能在凭据替换后继续安全复用。

MCP header 与技能设置页使用一致的字体、间距、搜索框尺寸和添加菜单样式。筛选保留在标题旁，环境状态保留在添加菜单旁，均位于同一工具栏。保留创建、导入和 JSON 导出操作。列表在内容区域内伸展，不依赖固定窗口高度。

保留 Store 图标的原有形状和尺寸。选中时反转前景与背景的表现。列表和横向来源导航使用共享 ScrollArea。虚拟列表、分页观察器和滚动复位都指向其视口。保留键盘焦点、可访问的操作名称及关闭详情后的焦点恢复。窄窗口、深色主题和实际滚动仍需单独验收。

### 失败与恢复

加载中、空结果和错误是不同状态。请求失败显示重试，不能伪装为空结果成功。外部目录失败时记录来源、游标和原始错误。保留来源的失败语义；没有证据时不延长超时，也不吞掉错误。

外部目录的请求截止时间同时覆盖响应头和响应体读取。收到成功响应头不代表停滞的 JSON 响应体已读取完成。

安装操作显示忙碌和已安装状态，并阻止重复提交。安装失败显示错误，允许再次尝试。目录重试不代表重新安装本地内容。尝试刷新时，可以继续显示已有订阅快照。

## 考虑过的替代方案

- 把发现入口留在各个设置页：不采用，因为用户浏览前就得先知道来源。
- 为匹配短显示名而修改来源 ID：不采用，因为缓存身份和精确安装目标必须稳定。
- 另建安装器或在 MCP 设置中保留第二套发现侧栏：不采用，因为必须保留现有安装保护，发现和提供商配置归资源市场所有。
- 将“我的资源”放入本层：不采用，因为其隐藏导航和编辑行为属于独立草稿 #21834。

## 验证

- AC1 — `src/renderer/pages/marketplace/MarketplacePage.tsx`、`src/renderer/pages/marketplace/MarketplaceSkills.tsx`、`src/renderer/pages/marketplace/RegistrySkillsCatalog.tsx`、`src/renderer/pages/marketplace/useMarketplace.ts`，以及 `src/renderer/pages/marketplace/__tests__/MarketplacePage.test.tsx`、`src/renderer/pages/marketplace/__tests__/MarketplaceSkills.test.tsx`、`src/renderer/pages/marketplace/__tests__/RegistrySkillsCatalog.test.tsx` 和 `src/renderer/pages/marketplace/__tests__/useMarketplace.test.tsx` 实现并测试多来源浏览、搜索、详情和分页，且不混淆来源身份。
- AC2 — `src/main/features/plugins/skills/cherrySkillMarketplace.ts`、`src/main/features/plugins/skills/SkillPackagePreview.ts`、`src/main/features/plugins/skills/PluginSkillDistribution.ts`、`src/main/features/plugins/skills/skillRemoteSource.ts`、`src/main/features/plugins/skills/__tests__/PluginSkillDistribution.test.ts` 和 `src/main/features/plugins/skills/__tests__/skillRemoteSource.test.ts` 实施精确目录校验安装、归档限制、预览复用与集合逐成员结果。
- AC3 — `src/renderer/pages/marketplace/RepositorySkillsDialog.tsx`、`src/renderer/pages/marketplace/MarketplaceSkillDialog.tsx` 和 `src/main/features/plugins/skills/PluginSkillDistribution.ts` 保持订阅管理与本地技能安装/卸载边界分离。
- AC4 — `src/renderer/pages/marketplace/MarketplaceMcpSources.tsx`、`src/renderer/pages/marketplace/MarketplaceMcpProvider.tsx`、`src/renderer/pages/marketplace/__tests__/MarketplaceMcpSources.test.tsx`、`src/renderer/pages/marketplace/__tests__/MarketplaceMcpProvider.test.tsx` 和 `src/renderer/pages/extensions/__tests__/ExtensionsCenter.test.tsx` 验证 MCP 发现、提供商配置和跳转路由。
- AC5 — `src/renderer/pages/marketplace/MarketplaceComponents.tsx`、`src/renderer/pages/marketplace/MarketplacePage.tsx` 和 `src/renderer/pages/marketplace/__tests__/MarketplacePage.test.tsx` 验证共享 ScrollArea 视口分页、键盘操作和焦点行为。
- AC6 — `src/renderer/pages/marketplace/__tests__/RegistrySkillsCatalog.test.tsx`、`src/renderer/pages/marketplace/__tests__/MarketplaceSkills.test.tsx` 和 `src/main/features/plugins/skills/__tests__/skillRemoteSource.test.ts` 验证加载中、空目录和错误状态的区分及重试恢复。
- AC7 — 本双语记录及其 `.i18n.yaml` sidecar 独立记录已交付的商城契约，不与后续扩展中心层混杂。

## 后果

远端服务可能改变结构、响应变慢或不可用。之前的偶发目录错误未能复现；请求成功不能证明当时的原因，也不能证明已修复。

本工作区的定向渲染进程、主进程和共享测试已通过。Electron 检查覆盖深色、浅色及窄窗口布局、真实临时 ZIP 安装和卸载、智能体创建以及内置 MCP 添加。这些检查不代表打包应用、Windows/Linux 或真实外部提供商执行通过。验收证据完整前，不把此文档改为 implemented。

回滚沿用现有安装恢复行为。撤销目录界面修改时，必须保留用户已安装的技能和订阅。本契约不引入数据库迁移。
