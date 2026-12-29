# Agent Note: 官方插件独立于 Cherry Studio 更新

Status: proposed

[English](2026-12-29-official-plugin-online-updates.md) | 中文

## 问题

用户正在评审 PR 42，希望只更新 GitHub 插件，不升级 Cherry Studio 或 Git 插件。用户应能看到可用版本、自行决定是否安装，并知道何时生效。插件空闲且可以安全释放时，直接在当前进程切换。更新不能打断克隆或丢失尚未保存的评审内容。

## 当前行为与证据

在 `001c222ca864` 上，只把 [GitHub 清单](../../../../plugins/github/plugin.json)中的版本从 `1.0.0` 改为 `1.1.0`，可以通过[离线解析](../../../../src/main/features/plugins/package/official/manifest.ts)。增加 `extensions["com.cherryai.github"]` 不改变宿主读取的字段。在 `com.cherryai.studio` 内增加 `metadata`，或只把嵌套 Schema 的标签改为 `schema-v1.0.1`，都会被拒绝。

[目录客户端](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts)已经能筛选兼容版本。[管理器](../../../../src/main/features/plugins/PluginManagerService.ts)会剔除已安装的 ID，[IPC 处理器](../../../../src/main/ipc/handlers/plugin.ts)固定传入 `installOnly: true`。[重启测试](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts)直接调用管理器暂存更新，[激活逻辑](../../../../src/main/features/plugins/package/official/OfficialActivation.ts)在恢复时才读取候选版本。目前只有隔离试跑向[加载器](../../../../src/main/features/plugins/package/official/runtime.ts)提供明确的 Worker 执行审批。

[预览](../../../../src/shared/ipc/schemas/plugin.ts)包含 `hostAccess`，加载器却没有把这份列表传给注册表。注册 Hook 时，注册表检查服务端模块自己的声明。目前 Git 和 GitHub 都在两处声明了 `agent.context.provide`。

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
| 发布方 | 发布不可变的包、兼容版本范围、签名目录记录和明确授予的执行审批。宿主负责验证。 |
| 插件作者 | 负责业务逻辑、随包页面和样式，并通过 [`setup(ctx)`](../../../../packages/plugin-sdk/src/server/index.ts) 注册贡献。宿主定义可用 API 和插槽类型。 |
| 插件管理器 | 选择可更新版本，将用户确认绑定到窗口和基础版本，按插件 ID 串行处理变更并提交安装记录。各窗口展示它提供的状态。 |
| 激活逻辑与[注册表](../../../../src/main/services/plugins/PluginRegistryService.ts) | 停止接收新调用，释放旧实例，在内部准备注册，提交后再公开。[窗口宿主](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)负责移除旧视图并使动作绑定失效。 |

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
  Gate -->|Busy or restart needed| Wait[Defer update]
  Wait -->|Retry or restart| Gate
  Gate -->|Live switch allowed| Drain[Retire old generation]
  Gate -->|Clean start| Trial[Prepare privately and revalidate]
  Drain -->|Released| Trial
  Drain -->|Cleanup failed| Stop[Stop dispatch and recover]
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

## 提案

### 精简安装契约

保留上游根清单和[首发格式](../../implemented/simplification/2026-12-28-official-plugin-contract-v1.md)。离线校验身份、版本、兼容范围、可执行入口、所请求的宿主权限和 Worker 协议。对于已知的 Cherry Schema 主版本，接受指定仓库和路径下兼容的次版本及补丁版本标签。安装时不联网获取 Schema。拒绝未知执行字段、未知权限请求、不支持的主版本和缺失的必需项。作者自定义的可选数据放在同级扩展命名空间中，不产生任何权限。

CLI、发布流程和安装器共用语义校验器。拒绝格式错误或无解的版本范围，报告出错字段的 JSON Pointer，区分目标不兼容与包本身无效。目前只用生成的 Schema 校验会放过 SDK `1.2.3.4`。依赖新增宿主 API 的版本必须提高最低版本要求。可选功能可以在运行时检查 API 是否存在，在旧宿主上跳过对应注册。

在 `setup(ctx)` 中注册 RPC、提供商、Hook 和明确声明的插槽贡献。新增 PR 操作、修改 WebView 布局或重新组合已有 GenUI 组件，只需发布插件。新的原生插槽或宿主 API 需要宿主提供支持。托管 MCP 需要先由宿主提供按作用域注册、按智能体挂载的适配能力。本提案保留官方清单对 `mcpServers` 的拒绝规则，社区包预览保持不变。

### 让已安装的插件可以更新

保留[首次安装确认流程](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)。检查目录时，将符合条件的发布版本与本机已安装的官方版本比较，停用的插件也参与。展示当前版本、兼容的最高新版本和包大小。IPC 区分首次安装与更新。主进程拒绝基础版本已变、更换来源、降级或已有待处理更新的请求。未经用户选择不自动下载。

用户确认更新前，展示权限变化和预计生效时间。短期有效的预览绑定发起窗口、基础版本、候选版本与权限摘要。只复用仍有效的授权。新增权限须明确批准，移除的权限在提交时失效。拒绝后保留仍符合条件的旧版本。已停用的插件保持停用。卸载使预览和待处理更新失效。

### 按完整发布版本切换

[现有发布流程](../../../../docs/dev/references/plugin/publishing.md)可在目录旁发布一份签名审批文件。目录结构不变，拒绝未知字段的客户端仍可读取。文件绑定当前目录序号，每项审批绑定插件 ID、版本和归档摘要。宿主使用内置公钥验证。插件不能通过包内声明自行取得审批。

分别审批热切换和 [Worker 执行](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md)。审批缺失、过期或无效时，只关闭对应选项。缺少热切换审批时重启生效，缺少 Worker 审批时显示已校验的静态 GenUI 文档。

只有新旧版本均获准热切换、宿主可以追踪全部资源且不会丢失工作或编辑时，才在当前进程切换。否则展示“更新待生效”、具体原因和重试或重启入口。旧实例完整释放后复用启动流程。内部准备阶段不得公开 Hook、发送业务事件或执行不可逆写入。复核并提交后，向所有窗口公开新实例。只有公开成功才能显示新版本正在运行。重新读取数据并确认目标相同后，才可恢复原页面。

## 兼容性与迁移

先在更新界面接通现有的重启切换流程，再为已审核的版本开启热切换。客户端提供这些能力后，兼容的插件就可以独立发布。保留现有签名内容、安装记录、待切换描述和不可变的 Schema 标签。此前的客户端仍受原有限制。不能用开发构建的版本号推断首个支持安装器的版本。

[分发决策](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)继续负责签名、离线恢复和撤销。在各自的替代方案交付前，继续要求重启切换和精确匹配首发 Schema URL。

## 验收标准

- AC1 — 在同一版客户端上，GitHub `1.0.0` 能看到兼容的 `1.1.0`，即使还有更高版本要求不同的 SDK。Git 保持原版本。点击下载前没有插件包请求。(verification: 安装器负责人，打包版 Electron 与签名测试目录)
- AC2 — CLI 和宿主接受兼容的 Schema 补丁版本和同级元数据，拒绝未知可执行入口与无解的版本范围，漏写 `hostAccess` 时将报错定位到该字段。检查期间不执行任何入口。(verification: 打包负责人，Schema 与归档样本)
- AC3 — 用户确认更新并重启同一版客户端后，新增 RPC 操作可用。未声明的受控 Hook、被拒绝的访问和旧代次调用都不产生宿主侧效果。(verification: SDK 负责人，注册表与安装器集成测试)
- AC4 — 取消、窗口竞争、授权变更和中途卸载都不能让过期更新生效。拒绝新增权限后保留仍符合条件的基础版本。停用的插件更新后，在用户明确启用前不执行代码。(verification: 安装负责人，IPC 与 SQLite 集成测试)
- AC5 — 两项审批齐备后，两个窗口都能在不重启 Cherry Studio 的情况下使用新版 GitHub 页面和 Worker。迟到的 PR 42 点击不能作用于 PR 17。多次切换后，GitHub 只保留一份生效的注册，旧 Worker 全部退出。(verification: 界面负责人，打包版 Electron)
- AC6 — 更新获批后，克隆尚未结束或评审尚未保存时推迟切换。缺少热切换审批时，曾运行过的插件即使停用再启用也不能原地切换。Worker 审批不匹配时显示静态文档。(verification: 运行时负责人，打包版 Electron)
- AC7 — 在释放、试运行、提交或公开阶段中断后，只恢复一个符合条件的版本或显示故障。目录过期时推迟更新。已撤销的基础版本永不恢复，已接受的命令最多执行一次。(verification: 激活负责人，故障注入与离线重启)
- AC8 — 目录续签后旧客户端仍可读取。旧目录序号或其他归档的审批既不能开启热切换，也不能启动 Worker。某一项审批有效时只放行对应选项。(verification: 发布负责人，签名样本)

## 风险

受信任的服务端可能持有注册表追踪不到的资源。无法确认清理完整时，默认重启生效。目录续签时只保留对应归档仍有效的审批。审批文件若未及时更新，热切换与 Worker 可能暂时不可用。归档校验始终不可省略。
