# Agent Note: 官方插件独立于 Cherry Studio 更新

Status: implemented

[English](2026-12-29-official-plugin-online-updates.md) | 中文

## 问题

用户正在评审 PR 42，希望只更新 GitHub 插件，不升级 Cherry Studio 或 Git 插件。用户应能看到可用版本、自行决定是否安装，并知道何时生效。插件空闲且可以安全释放时，直接在当前进程切换。更新不能打断克隆或丢失尚未保存的评审内容。

## 当前行为与证据

在 `001c222ca864` 上，只把 [GitHub 清单](../../../../plugins/github/plugin.json)中的版本从 `1.0.0` 改为 `1.1.0`，可以通过[离线解析](../../../../packages/agent-plugin-format/src/manifest.ts)。增加 `extensions["com.cherryai.github"]` 不改变宿主读取的字段。在 `com.cherryai.studio` 内增加 `metadata`，或只把嵌套 Schema 的标签改为 `schema-v1.0.1`，都会被拒绝。

当时[目录客户端](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts)能筛选兼容版本，但[管理器](../../../../src/main/features/plugins/PluginManagerService.ts)会剔除已安装的 ID，[IPC 处理器](../../../../src/main/ipc/handlers/plugin.ts)固定传入 `installOnly: true`。[重启测试](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts)绕过 IPC，直接暂存更新。当时只有隔离试跑提供 Worker 执行审批。

当时[预览](../../../../src/shared/ipc/schemas/plugin.ts)显示了 `hostAccess`，加载器却没有把这份列表传给注册表。注册 Hook 时只检查服务端模块的声明。Git 和 GitHub 恰好都在两处声明了 `agent.context.provide`，掩盖了这个缺口。

## 限界上下文与领域模型

| 概念 | 身份与生命周期 |
| --- | --- |
| 发布版本 | 由插件 ID、版本号和不可变的归档摘要标识。同一版客户端可以接受多个发布版本。 |
| 安装记录 | 同一用户配置下，某插件已提交的版本和启用意愿。运行实例退出后记录仍在。 |
| 更新 | 候选版本绑定用户看到的已安装版本摘要和审核过的权限。仅提示更新不会改变安装状态。 |
| 激活 | 同一代实例的调用、页面、Worker 和扩展贡献都来自同一个发布版本。换代后旧句柄失效。 |

发布推进签名目录，更新改变本地安装版本。热切换在当前桌面进程中完成更新。重启同一版客户端也可以完成更新。

## 所有权与边界

| 所有者 | 写入内容与使用方 |
| --- | --- |
| 发布方 | 发布不可变的包、兼容版本范围、签名目录记录和热更新审批。宿主负责验证。 |
| 插件作者 | 负责业务逻辑、随包页面和样式，并通过 [`setup(ctx)`](../../../../packages/plugin-sdk/src/server/index.ts) 注册贡献。宿主定义可用 API 和插槽类型。 |
| 插件管理器 | 选择可更新版本，将用户确认绑定到窗口和基础版本，按插件 ID 串行处理变更并提交安装记录。各窗口展示它提供的状态。 |
| 激活逻辑与[注册表](../../../../src/main/services/plugins/PluginRegistryService.ts) | 停止接收新调用，释放旧实例，在内部准备注册，提交后再公开。[窗口宿主](2026-12-27-plugin-ui-surfaces.md)负责移除旧视图并使动作绑定失效。 |

## 不变量

1. 只有用户明确选择、版本更高且兼容的官方包才可替换用户看到的基础版本。每个安装实例至多有一个获批候选和一个已公开的运行代次。检查更新和下载预览都不执行插件代码。
2. 准入前验证目录签名、有效期、撤销记录、最低安全版本、归档完整性、身份、版本范围与所请求的访问权限，提交前复核。只有已提交且原先启用的版本可以借助过期的本地检查点恢复。
3. 注册和调用宿主受控操作时，宿主要核对当前声明、实际授权、策略、资源和激活代次。仅凭权限摘要一致不能授予访问权。进程内受信任代码仍沿用现有信任边界。
4. 禁止混用不同版本的文件、重放已接受的写操作或把旧动作指向新目标。保留用户设置、智能体历史、工作树和独立安装的 Git 插件。

## 生命周期、失败与恢复

```mermaid
flowchart TD
  Check[Check signed catalog] -->|Newer compatible release| Offer[Show available update]
  Offer -->|User requests download| Preview[Verify package and compare access]
  Preview -->|Cancelled or stale| Discard[Discard preview]
  Preview -->|User confirms| Pending[Approved candidate]
  Pending -->|Disabled| Enable[Wait for explicit enablement]
  Pending -->|Enabled| Gate{Recheck eligibility}
  Enable -->|User enables| Gate
  Gate -->|Busy, expired or restart needed| Wait[Defer update]
  Gate -->|Base revoked| Stop[Stop dispatch and recover]
  Wait -->|Retry or restart| Gate
  Gate -->|Live switch allowed| Drain[Retire old generation]
  Gate -->|Clean start| Trial[Prepare privately and revalidate]
  Drain -->|Released| Trial
  Drain -->|Cleanup failed| Stop
  Trial -->|Healthy| Commit[Commit installation]
  Trial -->|Failed after code ran| Stop
  Commit --> Publish[Publish new generation]
  Publish -->|Failed| Stop
  Publish -->|Ready| Active[Show new active version]
```

切换前，在插件锁内复核已安装版本的摘要、授权和发布版本是否仍然有效。丢弃过期预览。目录过期则推迟准入。若克隆尚未结束或页面有未保存的编辑，保留仍符合条件的运行版本，允许用户稍后重试。无法确认页面状态时也按忙碌处理。版本被撤销时优先执行撤销。

冷启动要求当前进程从未执行过该插件的任何版本。已运行过的插件停用后再启用，仍须通过热切换检查。先暂停各窗口的新调用，再核对是否有操作刚刚开始。若有，推迟更新，让仍符合条件的旧版本继续接收调用。确认仍空闲后，使旧动作审批失效，关闭页面，终止 Worker 并等待清理完成。清理超时后暂停分发，直到恢复完成。

复用 `pending.json` 的现有阶段。执行候选代码前先标记 `trial`。流程中断时，以已提交的安装记录决定如何恢复。若试运行中断且记录仍指向旧版本，丢弃候选，在干净的进程中重新验证基础版本。若记录已指向新版本，补完清理并恢复该版本。原生代码运行后发生故障，必须在新进程中重试。两个版本都不符合准入条件时，保持插件不可用并说明原因。

## 可证伪假设与重新评估条件

[GitHub](../../../../plugins/github/src/identity.ts) 和 [Git](../../../../plugins/vcs/src/server/index.ts) 都将清单版本编入服务端。即使只改页面，服务端字节也可能改变。若多轮切换后仍有旧监听器、子进程、运行中的操作或可响应动作的旧视图，就取消该版本的热切换资格。如果声明的 SDK 无法支持某项必需功能，发布前应提高最低 SDK 版本。

## 考虑过的替代方案

每次更新都重启便于恢复，但会打断日常的界面修复。只替换 HTML 或 Worker 文件可能让新视图触发旧动作。允许任意执行字段会掩盖作者的配置错误。让客户端枚举每条插件命令，会迫使普通业务变更也跟随客户端发版。

## 决策

### 精简安装契约

保留上游根清单和[首发格式](../simplification/2026-12-28-official-plugin-contract-v1.md)。离线校验身份、版本、兼容范围、可执行入口、所请求的宿主权限和 Worker 协议。对于已知的 Cherry Schema 主版本，接受指定仓库和路径下兼容的次版本及补丁版本标签。安装时不联网获取 Schema。拒绝未知执行字段、未知权限请求、不支持的主版本和缺失的必需项。作者自定义的可选数据放在同级扩展命名空间中，不产生任何权限。

CLI、发布流程和安装器共用语义校验器。拒绝格式错误或无解的版本范围，报告出错字段的 JSON Pointer，区分目标不兼容与包本身无效。目前只用生成的 Schema 校验会放过 SDK `1.2.3.4`。首发后，依赖新增宿主 API 的插件必须提高最低版本要求。可选功能可以在已经发布的旧宿主上跳过对应注册。

[首发简化决策](../simplification/2026-12-29-plugin-contribution-declarations.md)为尚未发布的 SDK 和插件包规定一套注册契约。Hook 错误策略随处理函数一起注册，受保护的权限仍在清单中声明并在运行时检查。

在 `setup(ctx)` 中注册 RPC、提供方、Hook 和明确声明的插槽贡献，并通过 `ctx.registerMcpServer` 注册托管服务。新增 PR 操作、修改 WebView 布局或重新组合已有 GenUI 组件，只需发布插件。新的原生插槽或宿主 API 需要宿主提供支持。[托管 MCP 决策](./2026-12-29-official-plugin-hosted-mcp.md)将这些更新规则用于运行时注册和按智能体挂载。官方清单仍拒绝 `contributes.mcpServers`，社区包预览保持不变。

### 让已安装的插件可以更新

[更新交付提案](../../proposed/architecture/2026-12-31-official-plugin-update-delivery.md)包含下文的 Worker 规则。定时检查、通知和自动判定热切换资格仍处于提案阶段。可用更新的筛选、宿主权限、激活与恢复仍由本决策约束。

保留[首次安装确认流程](2026-12-28-plugin-host-extensions.md)。检查目录时，将符合条件的发布版本与本机已安装的官方版本比较，停用的插件也参与。展示当前版本、兼容的最高新版本和包大小。IPC 区分首次安装与更新。主进程拒绝基础版本已变、更换来源、降级或已有待处理更新的请求。未经用户选择不自动下载。

[安装器](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts)将 `plugin.official.preview_update` 绑定到已安装版本和摘要。只有 `plugin.official.confirm_update` 可以暂存这次预览。[设置面板](../../../../src/renderer/pages/extensions/plugins/OfficialPluginSettings.tsx)从安装记录读取待生效状态，重试时复用已下载的包。

用户确认更新前，展示权限变化和预计生效时间。短期有效的预览绑定发起窗口、基础版本、候选版本与权限摘要。只复用仍有效的授权。新增权限须明确批准，移除的权限在提交时失效。拒绝后保留仍符合条件的旧版本。已停用的插件保持停用。卸载使预览和待处理更新失效。

已安装包记录用户接受的权限范围。每个插件在 `plugin.official.denied_access` 中记录用户关闭的权限，只能缩小授权范围。主进程对受保护的 Hook 和宿主调用检查[有效授权](../../../../src/main/features/plugins/package/official/access.ts)。渲染进程向官方插件发出的 RPC 必须携带激活代次。

### 按完整发布版本切换

[现有发布流程](../../../../docs/dev/references/plugin/publishing.md)在目录旁发布单独签名的 `approvals.json`。目录结构不变，拒绝未知字段的客户端仍可读取。文件绑定当前目录序号，每项审批绑定插件 ID、版本和归档摘要。宿主使用内置公钥验证。插件不能通过包内声明自行取得审批。

评审官方包时一并检查 [Worker 代码](2026-12-27-plugin-slot-web-worker.md)。启用已验签的插件包即可使用其声明的 Worker。宿主忽略旧签名审批中的 `worker` 字段。热切换依据缺失、过期或无效时，正在运行的版本需等到重启后再替换。

[客户端](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts)只在内存中保留审批，即使目录返回 HTTP 304 也重新校验。[激活模块](../../../../src/main/features/plugins/package/official/OfficialActivation.ts)在刷新后重新验证运行中的包。只有热切换资格变化时，保留已挂载的插槽文档、Worker 和页面选择。

只有新旧版本均获准热切换、宿主可以追踪全部资源且不会丢失工作或编辑时，才在当前进程切换。否则展示“更新待生效”、具体原因和重试或重启入口。旧实例完整释放后复用启动流程。内部准备阶段不得公开 Hook、发送业务事件或执行不可逆写入。复核并提交后，向所有窗口公开新实例。只有公开成功才能显示新版本正在运行。重新读取数据并确认目标相同后，才可恢复原页面。

## 兼容性与迁移

支持此流程的宿主可以独立更新兼容插件。现有签名内容、安装记录、待切换描述和不可变的 Schema 标签仍按原有准入规则使用。新生成的契约使用 `schema-v1.1.0`。Git 和 GitHub 保留原 SDK 范围。v1 的 `ui.worker` 标记保留在签名摘要中。仅新增 Worker 无需额外授权。此前的客户端仍受原有限制。不能用开发构建的版本号推断首个支持安装器的版本。

[分发决策](2026-12-18-official-plugin-distribution-and-server.md)继续负责签名、离线恢复和撤销。

## 后果

受信任插件可能持有注册表无法追踪的资源。存在这类提供方时需要重启。宿主无法可靠识别未保存的编辑，因此将所有打开的插件页面视为忙碌。用户可以关闭页面后重试。热切换审批延迟可能推迟版本替换。审批请求超时时，已验签的目录撤销记录仍然生效。

## 验证

- AC1 — `trial.sh --updates` 跳过不兼容的 GitHub 1.2.0，提供 1.1.0。只有点击下载才获取归档，Git 保持 1.0.0。
- AC2 — `officialManifest.test.ts`、`officialArchive.test.ts` 和 `schemas.test.ts` 覆盖规范的 v1 标签、同级元数据、非法入口、缺失的 `hostAccess`、无效版本范围和不执行代码的检查。
- AC3 — `PluginManagerService.test.ts`、`hostApi.test.ts` 和 `PluginHostIntegration.test.tsx` 验证重启后新 RPC 可用，并拦截未声明的 Hook、被拒绝的宿主调用和过时代次的句柄。
- AC4 — `PluginManagerService.test.ts` 和 `ExtensionsCenter.test.tsx` 覆盖取消、跨窗口竞争、权限变化、卸载、新增授权和停用插件延迟激活。
- AC5 — `trial.sh --updates` 将两个窗口先后切换到 1.1.0 和 1.3.0。页面和 Worker 版本一致，插件只有一份注册。切换到 PR 17 后，旧的 PR 42 动作失效。
- AC6 — `trial.sh --updates` 保留未保存的选择，等克隆取消后再切换。停用并重新启用后 1.4.0 仍待生效。重启后，新的 Worker 在热切换审批到达前就能运行。
- AC7 — `PluginManagerService.test.ts` 注入释放、试运行、提交和发布故障，并覆盖过期及撤销。`trial.sh --verify` 在崩溃恢复和离线重启后仅记录一次获批的创建操作。
- AC8 — `b6f6a4bcfdbe` 的目录校验器接受续期后的 Git 和 GitHub 目录。`release.test.ts` 和 `officialDownload.test.ts` 验证旧签名、热切换资格、过期序号、错误归档，以及审批超时仍执行撤销。
