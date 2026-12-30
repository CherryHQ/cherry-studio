# Agent Note: 官方插件分发、服务端信任与智能体集成

Status: implemented

[English](2026-12-18-official-plugin-distribution-and-server.md) | 中文

[在线更新决策](2026-12-29-official-plugin-online-updates.md)允许经审批的版本在旧实例完整释放后免重启切换。签名发布、撤销、用户确认和重启恢复仍由本文约定。

[首发契约](../simplification/2026-12-28-official-plugin-contract-v1.md)将官方包限定为服务端入口。分发信任与安装确认仍由本文约定。

本文保留 12 月 18 日的分发与服务端决策。12 月 27 日退役外部 React 加载方案，共享宿主模块会使独立发布的界面依赖渲染进程导出。包校验通过不授予在窗口内执行界面代码的权限。[宿主扩展决策](2026-12-28-plugin-host-extensions.md)以手动安装和独立偏好替换 GitHub 最初的静态注册与跨所有者迁移。校验、用户确认与仓库归属规则继续适用。[外部插件界面](2026-12-27-plugin-ui-surfaces.md) 记录了独立包的试跑结果与适用范围。下文的迁移场景和验收目标不代表已经交付。

[Git 官方包决策](2026-12-28-git-official-package.md)取消 Git 的内置例外。Git 与 GitHub 独立安装，现有仓库操作和工作树安全规则继续适用。

## Problem

迁移前，GitHub 通过[后端启动入口](https://github.com/CherryHQ/cherry-studio/blob/dce0c7e904feea3a3b9ed938a31139f21df83c74/src/main/services/plugins/registerBuiltinPlugins.ts)和[窗口启动入口](https://github.com/CherryHQ/cherry-studio/blob/dce0c7e904feea3a3b9ed938a31139f21df83c74/src/renderer/services/plugins/registerBuiltinUiPlugins.ts)随应用发布。只把文件移到应用外会丢失可信模块身份、样式和仓库路径映射。若把下载的清单直接当作内置模块，普通导入就能请求执行特权。

用户应能独立安装 GitHub，让选定的智能体评审 PR，在对话和 PR 页面编辑同一份草稿，并在合并后归档评审。关闭页面、切换账号、漏收通知或更新插件都不得把工作交给错误的对象、重放写操作或删除仓库。

## Decision
### 范围和身份

Git 和 GitHub 都使用签名目录。GitHub 承载源码评审、构建、Schema、发现、撤销与问题反馈。npm 分发带版本的安装包。安装和执行在本地完成，无需网站或预先登录 `gh`。

本提案将[模块边界](2026-12-02-plugin-module-boundaries.md)中的原生后端执行方式扩展到明确批准的第一方包，为该来源扩展[插件所有权](2026-12-16-plugin-ownership-and-lifecycle.md)契约，调整 [Git 与 GitHub](../feature/2026-12-03-git-github-plugins.md) 的分发与评审绑定，并把[智能体客户端](2026-12-17-agent-plugin-client.md)的输入组装移到 Harness 边界。普通导入的 UI 仍为声明式。第三方代码遵循[沙盒提案](2026-12-12-sandbox-plugin-process.md)。以下新增名称、版本和 URL 均为拟议值。

| 身份 | 定义与查找 |
| --- | --- |
| `pluginId` | 从 `plugin.json` 的名称和版本生成后端、UI 和发布身份。工作区包名仅定位源码。导入、覆盖、恢复和升级都要保护 `builtin.*` 与 `cherry.*`。同名未知来源的数据和授权不得继承。 |
| Git | `plugins/vcs` 构建 `cherry.git`。按令牌、所属插件和 `providerId` 解析 `vcs.repository` 契约。Git 实现 ID 从插件 ID 派生，同一插件可提供多个实现。按所属插件与供应器 ID 解析 `worktree`。 |
| MCP | 经 `plugin_component` 将 `(pluginId, componentKey)` 映射到稳定的 `serverId`。用 `serverKey` 区分生效连接配置、账号范围和兼容实现。无法确认兼容时使旧绑定失效。 |

### 所有权和持久化

每行指定该事实的唯一写入者。读取方通过所有者请求变更。沿用[插件持久化](2026-12-03-plugin-persistence.md)和[包投影](../../implemented/architecture/2026-12-12-skill-mcp-plugin-migration.md)。

| 事实 | 写入者 | 读取方与生命周期 |
| --- | --- | --- |
| 签名版本与安全下限 | 受保护的发布工作流 | 客户端缓存已验证元数据、最高序号和撤销记录，卸载后保留。目录无权启用插件。 |
| 安装摘要、版本、来源、启用意图和候选 | [PluginManagerService](../../../../src/main/features/plugins/PluginManagerService.ts) 经安装数据服务 | 设置与执行宿主读取 `plugin_installation`，每个 ID 最多一份待切换描述。内置项使用 Preference。没有实例不能推断启用意图。 |
| 已授权的宿主能力 | 宿主设置经 Preference | API、注册表、输入和派发入口读取已批准的发布者、ID 和范围。插件存储无权授权。重装重新确认。 |
| 激活和调用 | [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) | 激活实例持有 RPC、能力实现、钩子、订阅与清理句柄。每次调用独立取消。同 ID 注销后不能复用旧激活身份。 |
| 已发布 UI | 各窗口的 [UiPluginRegistry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) | 视图、命令和菜单读取同一快照。主进程用进程内修订号排列目录变化，窗口在条目移除后仍拒绝旧修订。 |
| PR 关联、草稿和处理状态 | GitHub 后端 | 页面、MCP 和自动化共享插件 KV 或实体记录。缓存可丢弃，已发布变更以 GitHub 为准。 |
| 会话来源、轮次、审批、历史和归档 | 智能体领域经 [AgentLifecycleService](../../../../src/main/ai/agents/AgentLifecycleService.ts) 与会话服务 | 客户端获得限定范围的摘要和投递结果。即使没有工作树，宿主也记录创建来源和用途。移除插件保留对话。 |
| 环境绑定与释放 | [WorkspaceEnvironmentService](../../../../src/main/ai/agents/WorkspaceEnvironmentService.ts) | Git 创建和补偿外部资源，宿主负责提交和引用检查。清数据或卸载均保留用户仓库。 |
| MCP 偏好、连接与目录 | McpServerService 写用户选择，McpRuntimeService 管连接，McpCatalogService 发布目录 | 智能体桥只看到已启用、已挂载并获准的工具。停用父插件不覆盖各服务偏好。 |
| 任务跟踪和事件检查点 | McpTaskService 写 `job` 跟踪状态。McpEventSubscriptionService 写 `job_schedule` 订阅与投递检查点。 | 服务端持有实际执行与事件源。AgentSessionDeliveryService 管理投递受理。恢复前复核身份。 |

### 服务依赖与停机

箭头从调用方指向依赖方。第一组摘录已有 `WhenReady` 容器依赖。第二组为调用关系，包含拟议接入，不增加生命周期依赖。

```text
@DependsOn (selected)
  PluginManagerService -> PluginRegistryService, McpCatalogService, McpRuntimeService
  McpCatalogService -> McpRuntimeService -> WindowManager, BrowserSessionService
  McpAppViewService -> McpRuntimeService
  McpTaskService -> DbService, McpRuntimeService, AgentSessionDeliveryService, IpcApiService
  McpEventSubscriptionService -> DbService, McpRuntimeService, AgentSessionDeliveryService,
                                 AgentSessionRuntimeService, IpcApiService
  AgentLifecycleService -> PluginRegistryService, AgentSessionRuntimeService,
                           AgentSessionDeliveryService, TerminalService

Calls
  plugin IPC -> PluginManagerService -> verifier / installation transaction
  window host -> UiPluginRegistry -> scoped API / RPC -> main dispatch
  Agent adapter -> MCP bridge -> McpTaskService -> McpRuntimeService -> endpoint factory
  GitHub automation -> scoped Agent API -> AgentLifecycleService
  WorkspaceEnvironmentService -> PluginRegistryService -> Git provisioner
```

管理服务先恢复卸载与候选状态，保留内置 ID，读取启用意图，再发布已验证的注册。向 MCP 提供可撤销的端点查询，禁止反向等待管理服务启动。目录预热跳过尚无工厂的端点。就绪后恢复时，注册到达再重试。首个窗口延迟不能阻塞主进程就绪。数据库事务内禁止等待 UI、网络或插件代码。

停机时管理服务先于其依赖停止接受变更。先关闭受理入口，暂停投递与新连接，取消激活期工作，并在提供方句柄仍有效时等待已跟踪的补偿。使迟到结果失效，逆序释放资源，分别报告清理失败。任务与订阅监视器负责在备份、恢复及停机时暂停各自写入。平级服务不得假设停机先后。

### 清单、Schema 与安装包

使用 [Agent Plugins 1.1.0 根格式](https://agent-plugins.org/specification)。GitHub 示例声明必需的服务端入口。官方包不接受 `native.ui` 和托管 MCP 声明。社区预览仍可静态检查两者，不执行代码。

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  "name": "cherry.github",
  "version": "1.0.0",
  "displayName": "GitHub",
  "extensions": {
    "com.cherryai.studio": {
      "$schema": "https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/refs/tags/schema-v1.0.0/extension.schema.json",
      "engines": { "sdk": "^1.0.0", "cherry": ">=2.2.12 <3" },
      "native": {
        "server": "./com.cherryai.studio/server/index.mjs"
      },
      "hostAccess": ["agent.context.provide"]
    }
  }
}
```

1. 按版本和摘要固定[上游 Schema](https://agent-plugins.org/schemas/1.1.0/plugin.schema.json)。从纯数据 Zod 输入定义与宿主能力目录派生 SDK 类型、扩展和目录 Schema。CI 生成 `extension.schema.json`、组合的 `plugin.schema.json`、`catalog.schema.json` 与示例。对比重复构建、正反例和上一版兼容性。产物变化须升级 Schema 版本。
2. 内层 `$schema` 选择已知 Cherry 契约。编写工具显式关联组合 Schema，不能假设编辑器自动识别嵌套字段。CLI、CI 与宿主分别离线验证根和扩展，返回阶段与 JSON Pointer。拒绝重复键、未知原生版本、未声明入口与不兼容的宿主或 SDK 版本。禁止解析任意 URL 或退回旧执行入口。保留历史导入与独立技能兼容性。
3. 插件自行管理源码布局、依赖和构建命令。GitHub 使用 `@cherrystudio/plugin-cli/vite` 提供的可选适配器 `cherryPlugin()`，在打包依赖前检查私有导入并将宿主模块标为外部依赖。其他工具可以自行检查源码依赖图并提供相同的构建目录。源码检查帮助作者发现错误，不提供沙箱隔离。平台接收根目录下唯一的 `plugin.json`，每个声明的入口在 `com.cherryai.studio/` 下对应一个扁平 ESM 文件。翻译、SVG、带内联样式的 HTML 页面和[插槽 Worker](2026-12-27-plugin-slot-web-worker.md) 均可选。封装与回验都检查清单、文件布局和服务端模块链接，不执行入口或读取源码构建配置。CI 在签名前对比独立构建的结果。通过 `node --run build` 执行所选插件自己的 `build` 脚本。脚本需显式包含必要的准备和清理步骤。将生成的 `package.json`、清单和构建产物写入干净的暂存目录。每个暂存文件写入后，将其权限设为 `0644`，避免运行环境的 `umask` 影响 tar 文件头。保持构建目录和进程的 `umask` 不变。使用 `libnpmpack` 在内存中离线打包暂存文件，并禁用生命周期脚本。只有发布时需要 npm CLI。逐字节比较两次生成的压缩包。禁止安装脚本、运行时安装依赖和任意二进制。解包后回验。
4. SDK 在 `@cherrystudio/plugin-sdk/build` 统一维护各端宿主模块清单。CLI 和运行时共用一个链接器，按清单检查构建产物，无须加载 Vite。[链接器](../../../../src/main/features/plugins/package/official/link.ts) 对照实际服务端模块检查后端导出。禁止插件入口导入构建工具和宿主装配 API。第二份 SDK 的 WeakSet 不同，会被宿主拒绝。这项检查无法认证包来源。主进程按窗口、摘要和激活身份授权不可变资源。禁止任意导入、渲染进程使用 Node 或放宽全局 CSP。测试时排除[宿主 Tailwind](../../../../src/renderer/assets/styles/tailwind.css) 对 GitHub 源码的扫描。释放时清理样式、浮层与语言资源。
5. 插件通过同一个 npm 包的可选 `./contract` 导出公共类型、令牌和纯函数。消费方在 `package.json` 声明依赖，先使用工作区解析。构建时把契约及其纯依赖打入消费方的入口文件，SDK 由宿主提供。检查直接与传递导入，拒绝其他插件的实现和内部路径。npm 提供安装包，分发仓库提供目录和 Schema，无需在用户设备安装 npm 依赖。
6. `plugin.json` 只用 `engines` 检查宿主与 SDK 版本。拒绝旧的 `contracts` 字段。无论提供方内置还是独立下载，都由消费方按需调用 `ctx.getProviders(token)`。构建依赖不触发安装、启用或授权。提供方缺失或停用时只关闭相关操作。独立构建无法保证运行时版本一致，新增可选方法须先检查可用性，破坏兼容性的变更须使用新令牌，迁移期间可同时注册新旧令牌。

各插件自行验证构建后的行为，包括操作、设置、界面扩展和资源。发布 CLI 按清单比较两次独立构建的归档，并用第一份的摘要回验第二份。每次 CI 校验对每个插件调用一次这套共用流程。运行时测试通过受控样例调用生产链接器和加载器，验证 SDK 身份和注册行为，无须了解具体插件的槽位清单。验证期间只有插件测试和受信任的运行时试用会执行入口。

### 发布与信任

打包工具负责 npm 包布局、文件限制和完整性校验。开发者可以离线打包和验证本地构建，无需发布服务或预先安装插件。发布端为这些字节对应的目录条目签名。下载、安装和激活服务直接使用原包。宿主负责决定是否允许安装和运行。

任何人都可以通过 PR 提交源码。官方插件的源码须通过评审，合入 `CherryHQ/cherry-studio` 受保护的 main 分支下的 `plugins/`，再由 `plugin-release.yml` 发布。仅提交清单、外部产物地址、npm 发布者或包名均不能获得官方身份。CI 根据批准发布的版本在 `CherryHQ/cherry-studio-plugins` 生成发现数据，无需另行手工维护发布者或插件名单。

按 ID 精确选中一份仓库内的 `plugins/*/plugin.json`。使用批准的提交和锁定的依赖执行两次经评审的构建，分别指定全新的 `CHERRY_PLUGIN_OUT_DIR`，不提供发布凭据。插件自行选择工具。若采用远程构建，评审者须确认远端使用该提交，并在接受产物前验证来源。重复下载无法证明来源。逐字节比较归档，发布前重新核对清单。工作流不接受命令、路径或外部地址。维护目录时跳过构建。

| 顺序 | 发布契约 |
| --- | --- |
| Schema | CI 提交生成文件快照，按 [distribution.json](../../../../src/main/features/plugins/package/official/distribution.json) 中的版本打标签，匿名回读 raw 文件并验证引用和摘要。Schema 地址显式使用 `refs/tags/` 路径，避免后来创建的同名分支改变引用目标。不得覆盖已发布标签。单独上传 Actions 产物无法提供稳定 raw 地址。 |
| 包 | 由 `cherry.github` 和版本推导出 `@cherrystudio/official-github@1.0.0`。原样发布已通过测试的 `.tgz`，其中直接包含 `package.json`、`plugin.json` 和声明的插件文件。SDK 与契约导出另行维护。受保护的作业按 [官方插件 npm 授权决策](../bug-fix/2026-12-30-official-plugin-npm-auth.md) 发布，并生成来源证明。收录前回读公开的压缩包并与本地产物比较，只有字节一致才可复用已发布版本。 |
| 目录 | 最后在受保护的 `catalog` 分支签署并发布 `catalog.json`。按最新目录串行更新。绑定序号、有效期、渠道、源码 SHA、平台、兼容范围、能力摘要、npm SHA-512 完整性值、压缩包长度、最低安全版本与撤销项。由 ID 和精确版本推导下载地址。发布失败时旧目录可用至过期。 |

宿主固定一把目录公钥。签名目录认证唯一的 npm 压缩包，并使用其完整性值标识撤销项。npm 发布和目录授权分开管理。先校验 npm 完整性，再限量读取压缩包，核对 npm 包名、版本与清单和目录是否一致。在内存中限量读取 `package/` 下的普通文件，拒绝链接、重复条目和非预期文件。客户端不安装依赖、不跟随 dist-tag、不执行包脚本。生产发布前须评审密钥轮换并演练紧急撤销。开发密钥仅在隔离配置中生效。

启动刷新和手动检查共用固定目录地址 `https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/catalog/catalog.json`的条件请求。先验签再选兼容版本。拒绝元数据回退、过期目标和同版本换包。限制 HTTPS 重定向、主机、时间、并发和字节数。在私有暂存目录下载，支持代理、进度、取消和重试。解压前检查长度和摘要。拒绝路径穿越、绝对路径、链接、特殊文件、大小写与 Unicode 等路径冲突、多余文件、条目数超限、展开体积或压缩比超限。加载前复核路径归属、签名和实际字节。

离线启动允许使用已验证且未被本地已知策略撤销的安装，展示最后刷新时间。离线导入须匹配未过期的缓存目标，否则只允许查看静态信息。下架阻止新安装，安全撤销还禁止激活和回退。离线客户端无法获知新撤销。

### 授权与交互契约

签名验证并获用户明确同意后，主进程以整包信任运行原生后端代码。批准发布需接受相应剩余风险。宿主控制仅约束受管调用。GitHub 可以通过 Node 使用登录环境执行 `gh`。不得承诺文件系统强隔离或通用的 `github.read` 开关。受管写入统一经过 GitHub 适配器。若要求强隔离，原生发布须等待受限进程、UI 与 CLI 桥就绪。

| 机制 | 契约 |
| --- | --- |
| `ctx`、`ctx.api`、`CallContext` | 激活作用域持有存储、注册与释放能力。其 API 是限定范围的业务客户端。UI 使用 `usePluginApi()`。单次调用身份、代次、请求 ID 和取消信号由宿主提供。插件 UI 通过自己的 RPC 访问插件数据。 |
| `ctx.hooks.tap` | 所属领域定义观察、收集、转换或策略，以及时限和失败处理。Git 基线快照可能需要在编辑前完成。插件只能收紧审批，不能放宽。 |
| `ctx.events.emit/on` | 在现有后端到 UI 的通知上增加后端订阅。验证发布者、订阅者、载荷类型、范围和可见性。提交后发布事实，订阅者失败不回滚发布方。随激活释放订阅，不承诺持久投递。 |
| `ctx.registerProvider` 与 UI 的 `ctx.contribute` | 实现有明确归属的服务契约或注册窗口贡献。按需解析可选提供方。缺少 Git 时停用本地操作，远端评审仍可用。 |

`hostAccess` 限定请求上限。实际权限取声明、用户授权、策略、资源和有效激活范围的交集。新增能力默认拒绝，更新前预览差异。主进程、IPC、渲染端覆盖入口、回调和后台作业均须在注册与派发时检查。嵌入选中会话、创建会话、提交轮次、附加上下文、登记用户选择的工作区与归档插件创建的评审分别授权。关闭时只禁用受影响动作。单独保护宿主私有 SDK 入口、可执行文件查找与环境访问。插件授权和 App 可见性均不授予智能体审批或子智能体继承权。

宿主能力目录列明每个受保护操作、范围、拒绝结果与释放规则。对 GitHub，关闭 `agent.context.provide` 后停止所有自动附加，保留手动输入。`agent.conversation.embed` 允许为已关联或选中的会话提供评审界面，不隐含 `agent.sessions.create`、`agent.turns.submit` 或 `agent.sessions.archive`。自动归档默认关闭。拒绝 `workspace.register` 保留既有工作区。优先提供这些可执行的选项，暂缓通用的必需和可选权限分组。可选动作被拒绝时只降级对应功能。

### 生命周期与恢复

按插件 ID 串行处理。保留一个生效摘要与至多一个暂存候选。将下载的原始字节原子写入 `<pluginId>/<digest>.tgz`。重试时忽略写入中断留下的临时文件，复用已有压缩包前重新验证其内容。保留无关文件。重启或回滚时，加载前重新核对签名目录中的长度和完整性值。通过应用路径注册表推导位置。复用安装行、组件投影和原子替换的待切换描述。无需新增版本历史、操作日志、事件日志或授权表。

| 转换 | 提交点及失败行为 |
| --- | --- |
| 安装 | 验证后静态预览，绑定发送方、期限、ID、摘要和批准范围。在插件锁内保存压缩包，按当前策略复验落盘内容，再一并提交安装与 MCP 投影。仅有文件不能授权执行。激活失败保留意图，提供重试、停用和卸载。 |
| 启用 | 再次校验，注册后端，只发布已提交的贡献。区分已验证原生、内置和声明式包。出错时撤销部分注册。禁止放宽 `readUiManifest` 来导入可执行模块。 |
| 停用 | 同时提交意图与生效投影。即使清理失败也拒绝新调用。撤下 UI 与工具，收回句柄，暂停订阅，等待补偿并释放。关闭抽屉不取消已受理的轮次。提交前回滚环境创建，提交后保留会话和环境。已派发但不确定结果的写入标为未知，重试前先核对。 |
| 更新 | 拒绝更新时保留仍符合条件的版本。批准后记录基础摘要、候选摘要、授权摘要和阶段。激活前复核策略和基础版本。已停用的插件等到明确启用才切换。新旧版本均获批且插件空闲时，完整释放旧实例后再切换。其他情况等待进程重新启动。加载候选代码前先标记试运行。两个版本不得同时运行。 |
| 切换或恢复 | 健康检查成功后在同一同步 `withWriteTx` 中切换安装与组件投影，然后发布、使旧连接失效并清理待切换文件。以已提交行决定恢复。试运行中断且仍为旧行时丢弃候选，干净重启后复核旧包。新行只补清理。禁止回退到已撤销内容。授权缺失则拒绝对应操作。提交后的回归通过发布更高版本修复。 |
| 卸载 | 提示受影响草稿和任务。排空调用，使审批和候选失效，沿用已有分阶段卸载恢复移除投影与私有状态。占用文件重启后重试清理。保留历史、仓库、工作树和 `gh` 凭据。区分清缓存和清数据。重启可释放进程内残留代码。提供跳过已安装原生模块的启动方式，诊断不记录密钥或 PR 正文。 |

从元数据展示可安装、已安装、停用、待授权、待重启、不兼容、已撤销、故障与恢复状态，展示时不执行代码。分开记录包选择、用户意图和实例状态。Preference 和数据库提交不一致时执行较窄的授权范围。清缓存允许丢失展示提示。清数据或卸载须先提示再删除私有草稿与秘密。用户资产映射缺失时禁止将克隆重定向到可清除的存储。

### 智能体输入、输出和 Harness 归属

资源对话使用 `AgentChatSlot`，已知会话使用 `AgentConversation`，无界面命令使用 `api.agent.turns.submit`。提交只返回是否受理。当前后端通过 `agentContextProviderHook` 收集工作区上下文，而 [PR 抽屉](../../../../plugins/github/src/ui/GitHubPrAgentDrawer.tsx)与[无界面提交](../../../../src/main/ai/agents/agentPluginApi.ts)可将页面数据拼入用户正文。只关闭后端钩子仍会留下第二条路径。

1. 用户提交时捕获 PR、选区和修订。宿主将结构化快照绑定到插件、代次、会话和输入 ID。禁止按正文或当前焦点重新匹配。动态工作区数据独立收集，限制预算并支持取消。按来源去重、限制大小并标明不可信内容。
2. [Harness 适配器](2026-10-17-agent-harness-boundaries.md)在组装请求时检查权限，覆盖排队输入、重试和后台运行。撤权时取消收集，丢弃迟到数据，刷新缓存分区或在安全边界重建。已发送内容与历史无法撤回。分别验证 Claude Code 会话提示词与单次输入。Codex、ACP 或其他适配器缺少可靠边界时提供手动附加。
3. 跳转差异等临时操作限定到原窗口和视图。页面已关闭则返回不可用。工具摘要随真实调用保存。通过 GitHub 服务按 `reviewId` 和预期修订保存草稿。提交后通知，重开时重新读取。拒绝并发覆盖，发布前复核账号、PR 与头提交 OID。界面私有元数据不进入模型输入。

[Pi Durable 装配](../../../../src/main/ai/runtime/piDurable/durableDesktop.ts)归智能体适配器。提供可选的 `server/agent/pi-durable` 工厂，先开放有限的上下文分区和观察者。按运行时、智能体、会话、工作区、权限、子级范围及扩展修订选择。安装时限定命名空间，连接复用纳入扩展指纹。逐个输入按真实提交与记录映射读取，覆盖工具调用后的续轮。子智能体只继承明确允许的贡献。禁止暴露原始 Harness、同步事务或绕过审批的能力。未完成工作固定兼容修订或暂停。在验证分叉、重试、旧版本退出和恢复语义之前，暂缓开放任意转换、包装器、持久文档与原生任务注册。

### MCP 能力贡献

官方包仍拒绝托管 MCP 声明。[按智能体挂载的决策](./2026-12-29-official-plugin-hosted-mcp.md)涵盖运行时注册和 Tools。GitHub 注册 `review`，提供只读 PR 查询。其他包格式的独立服务保留已有的 `mcp.json`、历史 `mcpServers`、stdio、Streamable HTTP、SSE 和 MCPB/DXT 导入路径。

宿主按需创建和关闭连接，无需开放公共监听。拒绝重复的组件键。共享服务不能保存可变的当前会话。安装服务不会自动为任何智能体挂载。

下图和表格记录后续设想。官方包目前只支持通过智能体桥调用 Tools，资源、提示词、应用、任务和事件仍待实现。

```text
PR page -> plugin RPC --------> GitHub domain service <------ hosted review server
                                         |                          ^
                                  commit draft                      |
                                         |                  scoped tool call
                              notify -> re-read                     |
                                         |                          |
                                      PR page           Agent bridge / MCP App
```

| 能力 | 执行与降级 |
| --- | --- |
| Tools、Resources、Prompts | 逐连接协商。通过[智能体桥](../../../../src/main/ai/mcp/createMcpBridgeServer.ts)让每个操作只有一个模型可见入口，支持读取 PR、限定范围的差异资源和按需模板。分别核验用户、模型和 App 调用范围。能力缺失不得自动扩权。 |
| [Apps](../feature/2026-11-24-desktop-mcp-apps.md) | 隔离 HTML 绑定已记录调用、对话、服务身份与声明资源。限制 App 专用操作及网络来源。重开只读取 UI，不重复写入。停用后保留普通摘要。原生页面与 App 编辑同一份草稿。 |
| [Tasks](../feature/2026-12-16-mcp-tasks-agent-native.md) | 长扫描跟踪任务句柄，短暂等待或转入后台，处理输入、到期、取消与唤醒。只保存句柄无法恢复内存服务端任务。仅重新连接可验证的执行。首版返回 `reviewId`，用只读 `open_review` 打开 App。异步直接展示 App 需持久保存调用来源。 |
| [Events](../feature/2026-12-16-mcp-events-agent-native.md) | 只发布选定事实，定义筛选与载荷 Schema、账号范围和稳定事件 ID。通过流或轮询提供一次性、限时及常驻订阅。去重、记录检查点、限流并将载荷视为不可信。桌面投递无需 webhook。身份变化时暂停。 |

MCP 任务跟踪已提交的操作，事件报告随后可能发生的事实。智能体任务表达用户目标，Pi 任务执行 Harness 步骤，Cherry 作业调度或跟踪工作。通过标识关联，避免重复调度同一操作。插件停用关闭 App 交互并停止新投递。区分远端继续、已确认取消和结果未知。不能因断连而重发写入。

早期设想把类型化提供方绑定到清单生成的组件引用，以便宿主拒绝清单外的工厂。这条路径没有落地。新提案将工厂绑定到已验证的激活代次，仍为每条连接创建一个服务实例，共用 GitHub 领域服务。

[MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)、[Tasks](https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html) 和 [Events Beta](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) 协议细节由适配器处理。缺少扩展时保留普通工具输出或报告不支持的操作。禁止自动开放公共端口、远端回调或向其他桌面客户端授权。

### 合并、总结和归档

GitHub 按账号、主机和仓库身份统一维护每个 PR 的观察结果。在激活、刷新、网络恢复、有限频率的后台同步和空闲时核对受管评审。无需打开页面。只有确认 `MERGED` 才符合条件，包括后来观察到的网页合并与队列合并。`accepted`、`queued`、未合并关闭及读取失败均不触发。每个事实只经插件服务或显式适配到 [cherry-events](../../../../src/main/ai/mcp/events/internalEventRegistry.ts) 的一个 MCP 来源发布。禁止镜像全部内部事件或将事件回送。

1. 用户明确开启后，只允许自动归档通过此插件创建的专用评审会话。将绑定和处理进度移出 `pr_agent_sessions` 缓存。按账号、仓库、PR、合并身份、会话和绑定修订识别操作。通知前持久化待处理意图。旧缓存只辅助展示。创建中断时核对宿主来源。证据缺失或冲突则交由用户处理。
2. 确定性清理无需调用模型。若匹配订阅要求在原会话完成总结，订阅所有者须先登记待投递工作，与智能体领域协调受理，再等待相关工作结束。发出事件无法证明已投递。没有可靠检查点时保持待处理，禁止超时抢先归档。常驻触发器另开的会话有独立生命周期。
3. 拟议的受限 `api.agent.sessions.archive` 命令与新工作受理共用协调机制。在会话锁内复核授权、来源、用途与绑定未变、关联任务、子级工作、终端、审批、待投递及 MCP 唤醒。忙时保留工作并在核对后重试。单个轮次结束不足以证明空闲。禁止调用永久删除的 `requestDeletion` 对话框。归档提交时一起记录完成标识，避免崩溃或手动恢复后重复归档。重新绑定需重新确认。
4. 可恢复归档期间保留[环境引用](2026-12-03-plugin-derived-workspaces.md)。仅在永久清理且引用归零后，自动清理才可请求 Git 非强制释放无人占用的受管目录。存在未提交文件、未推送提交、子模块风险、锁、状态未知或 Git 不可用时保留。此流程绝不删除远端分支。清理干净工作树仍可能丢失被忽略文件。即时释放须另行定义只读历史和明确重选执行目录的恢复行为。

### 迁移、约束与演进

1. 确定契约并生成 Schema。分发前先在隔离配置的打包版验证加载。该构建排除两个静态启动入口、宿主别名与源码扫描中的 Git 和 GitHub。试验期间稳定版保持不变。验证 SDK 身份、禁止内部导入的规则、样式、浮层、设置、翻译、命令、Issues、PR 收件箱、差异、顶栏、抽屉与右侧面板。
2. 先验证本地生命周期，再验证 GitHub 发布、两个兼容版本、更新中断及应急撤销。契约评审后可并行开发结构化输入与只读托管工具。随后接入共享草稿与 Apps，再接入任务、订阅和归档。未支持的可选能力保持关闭。第二款插件应只需提供清单、端点和领域实现，无需在管理服务加分支或为 Harness 重复注册工具。
3. 移除静态注册前核对发布历史。已知 `builtin.github` 安装保留禁用意图。下载和执行已验证的新包前征求确认。拒绝、冲突或离线启动时保留数据和重试入口。幂等迁移设置、实体引用和受保护的秘密，不迁移旧授权。由宿主映射保留 `CHERRY_HOME/repos` 和 Git 工作树。移除 `data/repos` 回退。禁止移动用户仓库或重复注册。

## Alternatives considered

- 内层 ZIP 会增加一套打包、校验与存储格式。保留 npm 下载原件也支持离线使用。使用旧版嵌套试验包的用户需要重新安装。
- 单独发布 API 包会增加版本协调成本。让宿主维护契约 ID 和模块映射会使每个新领域都依赖宿主发版。消费方打包公共导出会重复少量代码，契约修复需要重新构建消费方。
- 一直内置 GitHub 会让修复依赖客户端发版。完全隔离可降低信任要求，但需要独立的 React、文件系统和 CLI 集成。签名本身无法提供隔离。
- 首版采用签名目录和重启激活，保留单一的可恢复提交点。经审批的在线更新复用该提交点。独立市场、逐插件轮询和版本台账会增加基础设施与故障模式。
- 所有页面经 MCP 或所有变化经阻塞钩子都会让视图生命周期与执行耦合。广播清理命令会丢失受理和重试语义。采用显式领域命令、限定范围的通知和状态核对。

## Verification

下列条目保留原验收目标与验证责任。AC6 的独立界面场景由[外部插件界面](2026-12-27-plugin-ui-surfaces.md)承接，禁止恢复外部 React 链接来满足该场景。

- AC1 — 一份清单决定两端模块、npm 分发包和目录身份。所有权冲突、重复组件及不兼容的宿主或 SDK 版本均在激活前失败。消费方可在宿主没有领域模块映射时加载，构建拒绝直接或间接导入其他插件的实现。即使 ID 和版本匹配，服务端和界面加载器也拒绝未经宿主 SDK 创建的模块。(verification: 契约测试，SDK 负责人)
- AC2 — CI 重复构建的 Schema 一致，标签可匿名回读。输入和源码提交相同时，CI 在 `umask 022` 和 `umask 077` 下生成的压缩包必须逐字节一致。CLI、CI 与离线宿主对正反样例及未知原生版本结论一致。CI 按清单 ID 分别选取两个不同的插件。未知或重复的 ID、被改动的清单以及不一致的归档均在发布前失败。无构建元数据的服务端产物应通过，非法模块导入在封装和归档回验时都应失败。Vite 适配器和独立链接器对服务端导入的判定一致。不使用 Vite 的构建也能通过同一套产物检查。 (verification: 发布工作流，构建负责人)
- AC3 — 篡改内容、回退目录、错误的 npm 身份或完整性值、非可信的目录签名、开发密钥、重复 JSON 键、路径穿越和解压膨胀均在执行前失败。(verification: 异常包样例，发布安全负责人)
- AC4 — 安装包与下载的压缩包逐字节相同。并发确认只提交一次。取消、离线重启、停用、重新启用和卸载保护用户文件，父级启停保留服务选择，各窗口拒绝过期句柄。(verification: SQLite 与 Electron，平台负责人)
- AC5 — 拒绝扩权保留旧版。在暂存、试运行、提交和清理时中断，恢复为唯一一致的安装与 MCP 投影或安全停用状态。撤销版本永不启动。(verification: 故障注入，安装负责人)
- AC6 — 无静态 GitHub 的打包宿主只加载一次独立 UI，在双窗口和深浅主题下保留所有评审入口，停用 Git 仍能远端浏览。(verification: Electron 前后对照，GitHub UI 负责人)
- AC7 — 实际 Harness 请求中的唯一标记证明跨输入、重试、子级、换页和撤权均无泄漏。覆盖排队、同文输入、重启与 Pi 扩展替换。(verification: 运行时请求记录，智能体负责人)
- AC8 — 工具只向已挂载的智能体及其委派的子任务提供一次。子任务沿用普通 MCP 审批。未挂载的智能体、App 专用操作与切换后的账号均不能绕过授权。(verification: Pi 与 Claude Code 集成，MCP 策略负责人)
- AC9 — 扫描中关闭页面仍可唤醒一次。支持恢复时重启只重连，不重新提交。App 编辑在原生页面重开后可见。历史不重复写入。(verification: 任务与 App 集成，MCP 负责人)
- AC10 — 本机、网页、排队合并与重复观察在中断后结果一致。普通归档不调用模型，要求总结时先完成总结。恢复后不重复归档。(verification: 投递竞态，GitHub 与智能体负责人)
- AC11 — 活跃工作和关联任务阻止自动归档。可恢复、共享、未提交、未推送或无法核验的工作树均在清理后保留。(verification: 真实 Git 仓库与 SQLite，工作区负责人)
- AC12 — 迁移重试保留禁用意图、可信关联、仓库与历史。冲突不转移所有权。重装重新确认。(verification: 有数据的配置升级，迁移负责人)

## Consequences
签名环境被攻破可能导致原生代码获准执行。生产发布须落实npm 发布和目录签署分权、轮换、到期和撤销演练。离线客户端可能保留有漏洞的版本。共享宿主导出限制独立升级，扩展前须确认客户端兼容。没有持久来源和投递协调就不能上线自动归档。断开的外部任务可能需要人工恢复。目录锁、忽略文件和共享仓库使激进删除工作树存在风险。
