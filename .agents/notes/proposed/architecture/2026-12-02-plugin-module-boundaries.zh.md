# Agent Note: 模块边界与统一插件系统

Status: proposed

[English](2026-12-02-plugin-module-boundaries.md) | 中文

## Problem

Cherry 需要可扩展的 UI 位置、打包页面、智能体能力和提供商。如果只在现有 import 外包一层插件管理器，状态所有权仍然隐含，内置功能与外部功能也会形成两条路径。冻结 SDK 或包格式之前，应先定义模块契约和数据所有权。

本文是设计提案，不是已交付插件能力的说明。产品方向已经确定：Pi Durable 是唯一内置智能体运行时；Pi 和 Claude Code 通过 Local Agent CLI 接入；第三方后端插件在 `@cherrystudio/sandbox`（`packages/sandbox`）内执行，第三方 UI 视图在隔离的 Electron guest 视图内执行。插件可以提供外部 CLI 适配、协议解析和预览。本文没有完成现有实现的迁移。

[运行时契约](../../implemented/architecture/2026-10-17-agent-runtime-contract.md) 继续拥有原生身份、输入接纳、观察与生命周期。本文增加插件组合、双宿主隔离以及目标内置/CLI 划分，不替换这些行为契约。[MiniApp 创作提案](../feature/2026-11-13-cherry-miniapp-skill.md) 继续拥有其创作流程。统一过程必须保留现有 MiniApp 身份、数据和授权。

## Proposal

[官方插件提案](2026-12-18-official-plugin-platform.md)定义签名第一方包的执行例外、版本化清单和 GitHub 分发路径。下文的隔离要求仍适用于第三方执行。

### 1. 先定义核心对象，再定义 API

Foundational Thinking 决定设计顺序：先定义数据形状、访问路径和并发所有者，再选择加载器或增加包装。模块是一项完整职责，不一定是单独发布的包。插件是包含一个或多个贡献的分发与生命周期单位；API 是这些贡献使用的契约。

| 对象 | 身份与所有者 | 主要访问方式 |
|---|---|---|
| PluginPackage | 带发布者命名空间的 ID、版本和不可变产物摘要；安装器拥有 | 不执行代码即可验证和查看 |
| Installation | 包修订、配置档、配置和已授予范围；插件管理拥有 | 启用、更新、停用和恢复中断的更新 |
| PluginInstance | 安装加执行作用域与代次；运行宿主拥有 | 激活、分发、取消和释放 |
| Contribution | 插件限定 ID、类别、契约版本和所属实例 | 按类别发现，选择并调用实现 |
| CapabilityGrant | 主体、操作和资源范围；宿主授权模块拥有 | 检查每次特权操作，撤销时不扩大范围 |
| ViewInstance | 贡献、窗口、可选会话/资源绑定和代次；视图宿主拥有 | 挂载、更新上下文和关闭 |
| ProviderDefinition | 贡献拥有的实现与配置 schema | 发现支持的操作 |
| Connection | 用户拥有的账号/配置和凭据引用 | 通过指定连接调用选定提供商 |
| AgentDefinition | 校验后的文件、运行时选择和已解析修订 | 实例化 Pi Durable 智能体或描述 CLI 启动配置 |
| AgentSession | 产品身份加原生后端/会话绑定；会话领域拥有 | 提交输入并观察原生事实 |

包、安装和运行实例相互区别。两个窗口可以展示同一个贡献，而不创建两个后端提供商。关闭视图释放其订阅，不终止无关智能体工作。更新包会产生新代次；旧消息和资源句柄不能获得新实例的权限。

#### 按设计模式划分插件范畴

Cherry 的插件体系采用双向**端口与适配器（六边形架构）**：正向 SPI 模式允许插件扩展 Cherry，反向 Capability Broker 模式允许插件经受控网关调用 Cherry 自身的业务能力。按设计模式对全部插件范畴归类，避免每个功能各自发明一套临时 API：

| 方向 | 设计模式 | Cherry 插件范畴 | 默认执行层级 | 详见章节 |
|---|---|---|---|---|
| 正向（宿主调用插件） | 声明式注册表 / 数据驱动配置 | 纯数据 LLM/WebSearch 目录与协议方言、主题与图标包、语言包、Skills（`SKILL.md`）、静态提示词/规则/助手/智能体定义、声明式远程 MCP 配置、快捷键/预设包 | 声明式（0 进程、0 代码执行） | 第 5、7、8 节 |
| 正向（宿主调用插件） | 控制反转 Slot 组合 + 视图来源/位置适配器 | 宿主渲染的声明式操作/设置、第一方 React slot（`SlotMap`）、第三方打包 MiniApp、MCP Apps、内联工具预览、侧面板、完整页面与文件预览 | Bucket 0（内置）或前端 `<webview>` 宿主 | 第 3、4 节 |
| 正向（宿主调用插件） | 类型化策略 / 驱动 SPI + 独立认证钩子 | 可执行 LLM、Memory、OCR、Web Search 与 Local Agent CLI 适配器（及独立提供商 `auth` 流程） | Bucket 0、Bucket 1（`O(1)` 共享沙盒 + `worker_threads`）或 Bucket 2..k | 第 8 节 |
| 正向（宿主调用插件） | 代理扩展 + 不可变拦截器管道 + 静态编译器 | Pi Durable 代理工具、斜杠命令、异步观察/转换/策略 hooks（`allow`/`deny`/`modify`）、Eve 风格文件声明智能体与可移植原生包导入器 | 静态扫描 + Bucket 1 或 Bucket 2..k | 第 7 节 |
| 反向（插件调用宿主） | 能力安全代理（Capability Broker）/ 传输无关门面 + IoC 注册 | Cherry 平台基础能力（`app.*`、`storage.*`、`file.*`、`network.*`、`notification.*`、`clipboard.*`）、AI 与产品能力（`ai.*`、`search.*`、`ocr.*`、`knowledge.*`、`memory.*`、`ui.*`）、上下文限定能力（`session.*`、`workspace.*`、`mcp.*`） | 单一 `CapabilityRouter` 同时服务 Bucket 0、`<webview>`、Bucket 1 与 Bucket 2..k | 第 6 节 |
| 横切运行时 | 分层 Extension Host + 多路复用 RPC + 代次围栏 | 惰性 `activationEvents`、`ProxyIdentifier` 多路复用、`ExtHostSupervisor` `MessagePort` 身份盖章、双端（`client`/`server`/`shared`）经主进程路由、`Disposable` 实例清理、`retireWait` 排空与熔断 | 覆盖 Bucket 1、Bucket 2..k 与 `<webview>` | 第 2、5、9 节 |

### 2. 模块所有权与依赖

#### 六类能力与依赖方向

先问谁定义行为、谁发起调用，再决定入口。插件是可以安装、启用和停用的交付单元。API 是调用者依赖的约定。一个插件可以同时消费宿主 API、贡献扩展点实现、向其他插件公开契约。

| 能力 | 谁决定行为 | 开发者从哪里接入 |
|---|---|---|
| 平台基础能力 | 插件平台管理注册、权限、通信和资源释放 | SDK 的注册原语、RPC、事件、存储与缓存 |
| 宿主业务 API | 按业务域组织，运行环境决定可用操作 | `api/agent`、`api/workspace` 和 `api/files` 分别管理会话、工作区和文件选择 |
| 宿主 UI | 宿主控制组件渲染与交互 | 页面挂载 `AgentChatSlot`、`AgentConversation` 或 `PluginDiffView` |
| 宿主扩展点 | 宿主声明何时、在何处调用插件 | 插件注册 Slot、Hook、环境供应器或 Diff 数据源 |
| 插件领域 API | 提供能力的插件维护兼容性 | 其他插件通过 `@cherrystudio/plugin-vcs/contract` 等公开入口依赖它 |
| 插件私有实现 | 插件自行演进 | Git CLI、GitHub 登录、PR 列表和评审策略留在各自包内 |

例如，GitHub 页面调用 Agent 创建会话时，宿主处理请求。宿主准备工作区时，会反过来调用 Git 注册的环境供应器。页面还可以挂载宿主会话组件。三条路径分别需要业务 API、扩展点和组件。把它们都塞进一个页面上下文，会迫使自绘页面先挂载聊天界面。

用以下四种变更检查边界。每次扩展都应通过[客户端契约和消费方验证](../../implemented/architecture/2026-12-17-agent-plugin-client.md)。

| 变更 | 需要修改 | 应当保持稳定 |
|---|---|---|
| 接入第二个同类插件 | 插件包、注册项和已声明扩展点的实现 | SDK、宿主领域处理器和 IPC 路由 |
| 新增宿主领域 | 领域契约、客户端、主进程实现，以及 SDK 和主进程的显式装配 | 通用调用运行时与传输层 |
| 为已有领域增加操作 | 领域契约、公开方法、校验和处理器 | 本地和 IPC 传输、插件注册表 |
| 增加传输方式 | 调用方身份绑定、取消和进度投递 | 领域处理器及插件所用的方法签名 |

窗口交互由所属领域提供。插件间的仓库、引用和评审标识由领域插件维护。宿主只把环境请求交给已注册的供应器。

#### 目标目录与公开入口

以下是源码的职责划分。以 [SDK 导出表](../../../../packages/plugin-sdk/package.json) 判断当前可用的导入路径。

```text
packages/protocol/src/{domain,ui}/
packages/plugin-sdk/src/
  shared/
  api/{agent,workspace,files}/
  server/agent/
  ui/{index.ts,agent/}
plugins/vcs/src/{contract,server,ui}/
plugins/github/src/{server,ui}/
```

宿主和 SDK 通过类型导入共享 `protocol` 中的值结构。会话导航和删除请求归 Agent，目录选择归 Files。两端共用 `plugin-sdk/src/api` 中的客户端。宿主适配器将协议值转换为本地调用或 IPC 请求。React 组件、绑定和可视扩展点放在 `ui/`。客户端契约不能导入组件、宿主私有服务或 Electron IPC。

新增同类插件只需注册实现，新增消费页面只需组合现有能力。只有宿主提供了可独立复用的新行为，才扩充 SDK。详见[客户端和边界验收](../../implemented/architecture/2026-12-17-agent-plugin-client.md)与 [Git 和 GitHub 协作](../../implemented/feature/2026-12-03-git-github-plugins.md)。

| 模块职责 | 拥有什么 | 不应拥有什么 |
|---|---|---|
| 业务领域 | 权威会话、连接、资源和变更 | 插件安装或 React 组合 |
| 插件管理 | 包校验、安装、修订、授权和更新事务 | 智能体循环或提供商特定业务逻辑 |
| 执行宿主 | 激活、传输端点、资源计量和释放 | 从业务领域复制的产品状态 |
| 贡献注册表 | 类型化注册、选择和注册生命周期 | 全局可变业务服务容器 |
| 能力边界 | 已认证调用者、输入校验、授权和错误编码 | 每个领域操作的第二套实现 |
| 客户端模型 | 可观察投影、稳定身份、重连排序和命令 | 第二个权威数据库 |
| UI 容器 | 布局、命名 slot、上下文和回退行为 | 对所有可能贡献实现的 import |
| 功能贡献 | 具体命令、选择器、预览和提供商实现 | 任意访问其他模块内部 |
| 渲染绑定 | observable 到 React 的绑定、视图挂载和渲染失败处理 | 协议解析或智能体完成判定 |

观察路径为领域状态 → 传输 → 客户端模型 → 展示模型 → 视图。用户操作通过显式命令返回。每个领域仍然是变更的权威所有者，插件边界向其委派。React 组件接收限定范围的数据与回调，不接收 Electron 对象、数据库句柄或无限制服务上下文。

主进程服务依赖必须保持无环并确保正确的停机排空顺序：

- **第 0 层（`SandboxService`，已落地）**：无头进程沙盒所有者，独占 `MXC_FFI_DIR`、共享 `SandboxManager` 和运行时 spec 构造，不声明 `@DependsOn(['WindowManager'])`；诊断弹窗的窗口绑定已拆分至依赖 `['SandboxService', 'WindowManager']` 的 `SandboxDiagnosticsService`（见 [沙盒插件宿主基础](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md)）。
- **第 1 层（`PluginHostService`）**：依赖 `['SandboxService']`，拥有插件实例、代次隔离、`ContributionRegistry` 和 `CapabilityRouter`。它不得通过 `@DependsOn` 直接依赖 `AiService` 或 `AgentSessionRuntimeService` 等业务服务。
- **第 2 层（领域与视图服务）**：`AiService`、`AgentSessionRuntimeService`、`WebSearchService`、`McpRuntimeService` 和 `MiniAppRuntimeService` 消费插件贡献，并把自身宿主能力处理器注册进 `CapabilityRouter`。停机时，领域服务先停止派发并排空在途工作，随后由 `PluginHostService` 释放实例，最后由 `SandboxService.onStop()` 回收沙盒进程。

沿用仓库现有分类。跨进程应用 schema 放在 `src/shared`；IPC 适配放在 `src/main/ipc`；生命周期托管的插件服务初期放在 `src/main/services`；安装记录放在 `src/main/data`。智能体集成保留在 `src/main/ai` 和运行时包中。

插件持久化严格划分为三层，确保第三方插件绝不向 Cherry 核心 SQLite 迁移链执行 DDL，核心业务表也绝不混入插件专属字段：

- **第 1 层（宿主自持的 Provider 无关领域卫星表）**：不可丢失的一等宿主业务记录（如工作区环境记录）在 `src/main/data/db/schemas/` 中维护表结构，仅建立**单向内指**外键（`REFERENCES agent_session(id) ON DELETE CASCADE`）并携带 `providerId` 区分提供商。核心表（`agent_session`、`agent_workspace`）绝不反向引用卫星表。
- **第 2 层（宿主托管的通用插件存储表——详见 [插件持久化 Spec](../../implemented/architecture/2026-12-03-plugin-persistence.md)）**：通过 `plugin_kv(plugin_id, key, value_json, revision, updated_at)`、`plugin_entity_state(plugin_id, entity_type, entity_id, namespace, key, value_json, revision, updated_at)`（建 `(entity_type, entity_id)` 与 `(plugin_id, entity_type, namespace, entity_id)` 索引）及 `plugin_secret(plugin_id, key, secret_value, updated_at)`，允许任意第一方或第三方插件保存全局状态、向规范 `EntityType` 实体（`session`、`workspace`、`agent`、`topic`、`assistant`、`knowledge`、`model`）挂载元数据、通过 `ctx.storage.batch` 与声明式钩子写意图在不跨 `await` 暴露 `tx` 的前提下实现同事务原子提交，并隔离存储凭据而无需改表。核心领域服务在永久删除事务中调用 `pluginStorageService.purgeForEntity(ies)Tx` 原子级联清理，插件卸载时按 `plugin_id` 原子清空。
- **第 3 层（非 SQLite 或物理隔离存储）**：可丢失或受 GC 生命周期约束的辅助状态（如 PR 检查/时间线、按回合 Git tree OID 快照与 UI 文件已审勾选）统一放进 `Cache`（内存或持久缓存，不建 SQLite 表）；确需本地关系索引的重型插件只能使用 `{userData}/plugins/data/<pluginId>/` 下的独立私有存储。凭据沿用 Cherry 统一的主进程 SQLite `authConfig` 存储约定（对渲染层与日志脱敏），便于后续统一引入服务端/库级加密。

在 renderer 侧采用与 [Renderer 架构](../../../../docs/dev/references/architecture/renderer.md) 一致的**薄契约分包加业务垂直切片混合拆分**：

- **零运行期协议底包 `packages/protocol` + 宿主平台 SDK `packages/plugin-sdk` + 物理隔离的 `plugins/*` 插件包（零 `@main/*` 与 `@renderer/*` 导入）**：在已有 `packages/ui` 与 `packages/file-preview` 之外，设立零运行期依赖的 `packages/protocol`（`@cherrystudio/protocol`）承载跨层公开值类型与枚举（如右侧面板布局策略/就绪态与会话作用域投影），让宿主核心（`src/renderer/`、`src/main/`）与 `packages/plugin-sdk` 共同依赖同一真源，既避免宿主核心反向依赖 `plugin-sdk` 的概念倒置，也从物理上消除类型漂移。`packages/plugin-sdk` 严格只承载宿主平台插件运行期契约与已有宿主真实锚点的扩展点（绝不放 VCS 或代码托管等业务领域 SPI、不提前堆积无宿主触发点的悬空 Hook，也不新造混合 Command/Menu/QuickPanel 的 `packages/ui-slots` 大杂烩包）。第一方领域插件放在 `plugins/*`（写入 `pnpm-workspace.yaml`，如 `plugins/vcs`、`plugins/github`），仅允许依赖 `@cherrystudio/plugin-sdk`、`@cherrystudio/ui` 以及可选的纯契约 `@cherrystudio/plugin-*/contract` 子路径（不绕过 `plugin-sdk` 直接导入 `@cherrystudio/protocol`）。
- **现有子系统各归其位，核心非插件业务域留在 `src/renderer/features/<domain>/`**：Command/ContextKey/Menu 继续留在 `src/renderer/components/command/` 与 `hooks/command/`，QuickPanel 继续留在 `src/renderer/components/QuickPanel/`，核心非插件 UI 域（`chat`、`agent`、`mini-app`）收口到 `index.ts` barrel，不把内部页面拆成 25 个以上 `packages/ui-*` 微包（保留 Vite HMR、Tailwind v4、TanStack Router、统一 i18n 和串行 typecheck 效率）。

不新增进程根目录，也不预先把所有功能搬成包。

#### 机械化模块隔离（编译期、Oxlint 与边界单测）

模块边界通过三层机械防线强制执行，而不靠口头约定：

1. **编译期与类型系统隔离**：
   - `packages/plugin-sdk` 与 `plugins/*` 均使用独立 `tsconfig`，绝不继承宿主路径别名（`@main/*`、`@renderer/*`、`@data/*`、`@application`、`@logger`、`@shared/*`），并按运行环境严格切分编译库（`src/shared/` 仅 ES2022；`src/server/` 仅 ES2022 + Node，无 DOM/JSX；`src/ui/` 仅 ES2022 + DOM + JSX，无 Node）。
   - 通过封闭的 `package.json` `exports` 封锁包内部路径（仅公开 `.`、`./contract`、`./shared`、`./server*`、`./ui*`、`./view` 等声明子路径）。
   - 用类型设计让非法状态不可表达：判别联合（强迫穷举处理 detached HEAD、跳过快照与鉴权错误态，且 UI DTO 类型物理不含原始令牌）、克制的领域类型区分（不对宿主仍为 `string` 的 ID 另造第三套 `Brand` 工具，待后续统一现有 `MiniAppId`/`RuntimeId`，仅对易混淆的领域值如 `TreeOid` 与 `CommitSha` 做区分）、最小权限上下文拆分（`ServerPluginContext`、启动注册期 `UiPluginContext` 与渲染期 React Hooks 彼此隔离）、oRPC 契约优先路由（`@orpc/contract`，Renderer 侧仅 `import type` 零 Zod 入包），以及三条扩展轴统一使用按领域分治的强类型 Token（`define*Hook` / `HookToken`、`defineSlot` / `SlotToken`、`defineProvider` / `ProviderToken` 配合 `ctx.getProviders(token)`），并由宿主托管的 `DisposableStore` 自动释放。
2. **Oxlint 强制约束（[oxlint.config.mts](../../../../oxlint.config.mts) `overrides`，CI `--deny-warnings`）**：
   - `plugins/**/*.{ts,tsx}`：禁止所有宿主路径别名、`electron`、`better-sqlite3`、`drizzle-orm/**`、相对路径越界到 `src/{main,renderer,shared,preload}/**` 以及 `window.api`/`window.electron`。
   - `plugins/*/**/*.{ts,tsx}`：禁止跨插件实现导入（`@cherrystudio/plugin-*` 根路径及 `./server`/`./ui`/`./shared`，以及相对路径越界 `plugins/`），**仅放行**纯契约子路径 `@cherrystudio/plugin-*/contract`（仅类型与 Token，零运行期副作用），让插件通过宿主 `ctx.getProviders(token)` 弱耦合协作。
   - `plugins/*` 与 `packages/plugin-sdk` 内部按运行环境约束：`contract/` 与 `shared/` 禁 Node/React/UI；`server/` 禁 React/UI/diffs 并禁止 `child_process` 的 `exec`/`execSync`（强制 `execFile` 参数数组）；`ui/` 禁 Node/`server/`/`@cherrystudio/sandbox` 并纳入 Cherry 渲染层 UI lint 规则。
   - `src/main/**` 与 `src/renderer/**`（仅白名单豁免两个显式启动注册文件 `src/main/services/plugins/registerBuiltinPlugins.ts` 与 `src/renderer/services/plugins/registerBuiltinUiPlugins.ts`）：禁止导入 `@cherrystudio/plugin-*`、`(?:^|\.\./)plugins/` 及 `@cherrystudio/plugin-sdk/{src,dist}/**`，机械保证宿主核心代码绝不反向耦合具体插件。
3. **边界依赖与 Second-Plugin 防泄漏单测**：复用 [Pi Durable 边界测试](../../../../packages/agent-runtime-pi-durable/tests/boundary/dependencies.test.ts) 模式，断言封闭的 `exports`、与 `pnpm-lock.yaml` 对齐的运行期依赖白名单、擦除类型后零非法运行期依赖，以及核心 SDK 与宿主管道中零具体插件或业务领域术语泄漏。

### 3. UI 组合与 slot

UI 容器声明每个 slot 的 ID、接受的贡献形状、作用域、顺序、数量规则和回退。容器渲染选中的贡献，不 import 具体功能。第一方功能与外部功能使用同一贡献契约。

先针对真实消费者提供有序列表与按 key 选择。单一位置可以选择一个实现。DSH 的 chain 和包装组合是有价值的先例，不是 v1 必须提供的 API。替换核心 UI 必须使用明确允许替换的 slot，不支持任意 DOM 替换。

注册属于某个实例，并返回释放句柄（挂载到该实例局部组件树的 `Disposable`，结合 Obsidian 实例级 `Component` 清理与 VS Code `subscriptions`）。停用实例会移除其注册与订阅。父级拥有的子 slot 随所有者消失。重复 ID 和不兼容契约导致注册失败；选择顺序必须确定。插件不能通过未校验的载荷占用其他插件的 ID 或优先级。

绝不为轻量操作或小控件（上下文菜单项、下拉选项、Tab、模型选择器、推理控件、输入框胶囊、树节点、角标或 QuickPanel 条目）挂载 `<webview>`。非 webview UI 贡献属于一个**开放的宿主代渲染数据协议族**：插件只传静态声明或可序列化数据与动作 ID，宿主通过 `@cherrystudio/ui` 拥有全部 DOM、样式、焦点、键盘导航与无障碍能力。典型协议形态包括：

1. **声明式命令与菜单加 `when` 条件**：静态 `commands` 与 `menus`（`message.context`、`selection.toolbar`、`composer.dropdown`、`fileTree.context`、`sidebar.tab`、`quickPanel.command`），由宿主安全上下文键引擎求值（对齐 `CommandContextKeyProvider`，绝不 `eval`）；触发前零 `<webview>` 且零后端进程，触发时通过 `callCtx` 注入目标项并调用 `registerCommand`。
2. **集合与树数据提供者**：`OptionProvider` 列表（动态下拉与 QuickPanel 搜索策略）、`TreeDataProvider` 层级树（侧边栏任务/文件/数据源树）与分页表格，由宿主负责虚拟滚动与键盘导航。
3. **实时状态与微件**：`StatusItem` 胶囊/徽标、侧边栏提醒指示器、后台任务进度条与消息元信息标签（费用、延迟、来源）。
4. **结构化弹窗、表单与设置页**：`ctx.ui.pick`、`inputBox`、`confirm`、`form(jsonSchema)`、多步向导以及由 `@cherrystudio/ui` 原生渲染的 manifest `settingsSchema`。
5. **领域能力投影**：模型选择器、推理/速度控件与账号配额条（`UsageSource`），直接从提供商模型目录与声明的 `requestControls` 投影生成（遵循 [提供商所有权](../../../../docs/dev/references/ai/provider-state-ownership.md)）；第三方提供商不自行绘制选择器控件。
6. **轻量装饰与悬停卡**：文件树状态角标、消息或代码块上方轻量操作条（类 CodeLens）以及宿主渲染的 Markdown 悬停详情。
7. **输入引用与附件提供者**：`@` 补全源与自定义附件选择器，返回限定作用域的只读上下文句柄。
8. **受限声明式卡片树（SDUI / Block Kit 风格）**：由极小闭集布局与内容节点（`Stack`、`Row`、`Text`、`Markdown`、`Badge`、`KeyValue`、`Button(actionId)`、`Collapsible`）组成的纯 JSON 树，用于多卡片同屏消息流与轻量信息面板，避免大量 `<webview>` 拖垮内存、焦点和滚动体验。

该协议族在架构上保持开放，但在交付上严格由消费者驱动：首版仅落地当前已有明确消费者的最小子集（`commands`/`menus` 加 `when`、`settingsSchema`、`requestControls` 投影、`OptionProvider`、`StatusItem` 与 `pick`），受限声明式卡片、`TreeDataProvider`、装饰与引用源按后续真实需求再渐进扩展，绝不提前发明无消费者的 UI DSL。

三种渲染形式共享 slot 位置，但不共享 JavaScript 对象身份：宿主代渲染数据协议、可信内置 React 组件（Bucket 0）、隔离 `<webview>` 视图（仅用于宿主原语无法表达的复杂自定义工具预览、Markdown 代码块/产物渲染器、自定义侧面板、完整页面、文件预览和 MCP Apps）。外部 React 函数不能跨进程传递。主题、语言、无障碍标签、焦点、尺寸和上下文更新是明确的视图契约。内置 UI 使用 `@cherrystudio/ui`；外部页面可以打包自己的框架。

加固 `@cherrystudio/ui` 的组件契约是开放宿主代渲染协议与纯数据主题插件的前提。当前 `src/renderer/` 中存在大量通过 `className` 覆写弹窗宽度/滚动布局、浮层 `z-index`/最大高度和按钮尺寸的做法，且绕开了库中已有的复合组件（`menu-list`、`tree-view`、`entity-selector`、`form`、`confirm-dialog`、`data-table`、`page-side-panel`）。在开放宿主代渲染协议或主题包之前，`@cherrystudio/ui` 必须收回并固化语义化弹窗尺寸与可滚布局、统一的浮层层级令牌与视口上限、语义化按钮/菜单变体，以及带交互契约测试（键盘导航、焦点回退、截断、暗色模式）的复合组件；同时收紧 renderer 的 `className` 边界，仅允许外部布局定位（通过 `uiContract`/lint 拦截 `z-*`、`rounded-*` 与硬编码高度覆写）。

冻结首批公开 slot ID 前，按三个切口渐进演进 renderer：第一步保持 Command/Menu/QuickPanel 留在各自原目录，在 `@cherrystudio/plugin-sdk/ui` 暴露四件套客户端插件契约（并在宿主自持的 `@cherrystudio/plugin-sdk/ui/agent` 暴露 Agent 槽位 Token）且同步加固所需的 `@cherrystudio/ui` 复合组件；第二步以 `plugins/*` 内置领域插件（`plugins/vcs`、`plugins/github`）和 Unit A 工具/代码块预览做试点，跑通 `(kind, version, schema)` 选择与宿主回退；第三步将三处模型选择器、`ModelSpeedControl` 与 Composer 收敛到共享无 React 客户端模型，并将核心垂直域提升至 `src/renderer/features/<domain>/`。

物理隔离的 UI 插件（`plugins/*` 禁止导入 `@renderer/*`）不能只靠裸 `SlotRegistry` 工作。因此 `@cherrystudio/plugin-sdk/ui` 将**启动注册期**（`defineUiPlugin({ id, setup(ctx) })`）与**组件渲染期 React Hooks** 明确分层，提供四项刚需能力：

1. **多形态 Slot 加 `ErrorBoundary` 隔离**：支持 `rightPanel`（携带 `readiness`、`instanceKey`、`widthPreset`、`canMaximize` 桥接入 `RightPanel.tsx`）、有序 `list`（`agent.session.header`、`agent.session.sidebarBadge`）、`keyed`（带版本的工具/时间线预览）与 `settingsPage`，区分 `root`/`session` 作用域并一律由宿主包裹 `ErrorBoundary`。
2. **双层设置页 Slot（`Settings > Plugins`）**：复用 `SettingsPage.tsx` 的二级子菜单模式（路由 `/settings/plugins/$pluginId`，接入 `settingsSearch` 搜索索引），同时支持声明式 `settingsSchema` 自动表单（适合简单与第三方插件）和自定义 `settingsPage` Slot（适合 GitHub Device Flow 登录卡片或 Git 路径探测等交互页，且页内可嵌入宿主渲染的 schema 表单块）。
3. **宿主上下文、动作、UI Context Keys 与隔离插件 i18n**：启动注册期提供 `ctx.commands.register(...)`、`ctx.i18n.registerLoaders(...)` / `ctx.i18n.registerResources(...)` 及参与表单准备的 slot（如 `agentWorkspaceProvisionerOptionsSlot`）；组件渲染期通过宿主 `PluginUiHostProvider` 注入 React Hooks（`useSessionContext`、`useHostActions` 提供 `toast`/`confirm`/`openExternal`/`submitAgentTurn`、`usePluginRpcClient`、`usePluginEvent`、`usePersistCache`、`usePluginContextKey` 桥接入 `CommandContextKeyProvider`、`usePluginTranslation`）。
4. **实例级 `Disposable`**：停用插件时统一反注册其全部 slot、上下文键、命令、事件订阅、设置项与已加载的 i18n 资源包。

**插件 i18n 命名空间隔离、按需加载与词典校验**：

- **每插件独立命名空间（`plugin:<pluginId>`）**：插件翻译绝不合并写入宿主默认 `'translation'` 命名空间（防止覆盖宿主或兄弟插件词条，并支持停用/卸载时彻底清理）。词典沿用扁平 `key -> string` 格式以对齐 [resolver.ts](../../../../src/renderer/i18n/resolver.ts)（`keySeparator: false`），且 `resolver.ts` 的 `resourcesToBackend` 仅响应 `'translation'`，避免访问插件命名空间时误加载宿主全量 JSON。
- **查词优先级与宿主代渲染文案**：`usePluginTranslation()` 以及宿主代渲染的插件声明文案（设置页标题/描述、命令名称）统一使用 `ns: ['plugin:<pluginId>', 'translation']`，优先命中插件自有词条，未命中再回退宿主共享词条（如 `common.*`）。
- **语言码归一化、懒加载与停用清理**：语言码（`zh-cn`、`zh_CN`、`zh`）统一归一化为 Cherry 的精确 BCP 47 写法（`zh-CN`、`en-US`，对齐 `load: 'currentOnly'`）。内置插件默认通过 `ctx.i18n.registerLoaders(...)` 按语言懒加载，仅拉取当前语言与 `en-US` 回退包，并在监听 `languageChanged` 时按需加载新语言（带代次围栏防止停用后异步写回）；轻量场景与单测可用 `ctx.i18n.registerResources(...)`。插件停用或释放时自动调用 `removeResourceBundle` 清理全部已加载语种。
- **词典校验与主进程边界**：第一方内置插件将词典放在 `plugins/<name>/src/locales/*.json`（`en-us.json` 为真源），由 `scripts/i18n-sync.ts`、`scripts/i18n-check.ts` 与 `scripts/i18n-check-values.ts` 自动发现并校验（对齐 `packages/file-preview/src/locales`）。外部第三方插件仅强制要求提供 `en-US` 回退包，不强制 18 语种齐全。主进程插件只返回结构化错误/状态 `code` 与 `data` 交由渲染层本地化，不在主进程维护重复词典。

第一个完整例子是工具预览：运行时事实 → 客户端工具模型 → 按 `(kind, version, schema)` 选择预览 → 内置或隔离插件视图。未知类型、schema 不匹配、插件停用和渲染失败时，保留宿主拥有的基础输入/输出/状态视图。预览代码不能判定执行完成或批准工具。

关于渲染层如何将 `CommandService`、`MenuRegistryService` + `ContextKeyStore` 与通用 `ExtensionPoint<T>` 统一收口（退役 `ActionRegistry` 并把 `agentDiffSourcePoint` 等纯数据源移出 `Slot` 语义）、`@cherrystudio/protocol` / `plugin-sdk` / `src/renderer` 依赖边界，以及执行分级 / Hook / HostBridge 护栏的具体设计，参见[统一渲染层 Contribution 内核](../../implemented/architecture/2026-12-16-renderer-contribution-architecture.md)。

### 4. 页面、MiniApp 与 MCP Apps

视图包含来源和位置。来源是打包 HTML/资源或 MCP App 资源；位置包括内联结果、面板、完整页面和文件预览。两种来源共享视图生命周期和授权上下文，协议适配保留各自加载与消息语义。打包页面不需要仅为渲染而启动 MCP server。

复用 MiniApp 包校验、guest 身份、授权、存储、网络策略和安装行为。旧 API 版本可以通过显式适配器调用同一能力实现。迁移保留安装身份、存储和已授予叶子权限；新增权限需要同意。网站书签不会自动获得插件能力。

标准 MCP Apps 与宿主专有扩展分开支持。仅在语义受支持时映射 Antigravity entrypoint 和宿主操作，并报告不支持的操作。CLI 可用不代表 UI 可用。视图销毁取消视图拥有的调用，不取消独立拥有的后台工作。持久草稿不能只依赖尽力而为的关闭通知。

#### 统一可移植包格式（Agent Plugins v1.0.0）与 MiniApp 打包对齐

外部可安装插件包统一采用 [Agent Plugins v1.0.0](https://agent-plugins.org/specification) 目录规范与**单一根目录 `plugin.json`** 清单，同时保留 Cherry 内部插件运行时底座（`packages/plugin-sdk`、`PluginRegistryService`、`PluginStorageService` 与 `@cherrystudio/sandbox`）：

```text
my-plugin/
├── plugin.json
├── skills/
│   └── <skill-name>/
│       └── SKILL.md
├── mcp.json
└── com.cherryai.studio/
    ├── web/index.html
    └── server/index.mjs
```

- **单文件清单（`plugin.json`）与 `extensions["com.cherryai.studio"]`**：根 `plugin.json` 是唯一 JSON 清单（不在根目录并列 `manifest.json`，也不在 `com.cherryai.studio/` 内维护第二份 JSON 清单）。便携身份与基础元数据（`$schema`、`name`、`version`、`description`、`author`、`homepage`、`repository`、`license`、`keywords`）放在标准顶层字段；可选的 Cherry 专属元数据与运行时声明全部放在 `extensions["com.cherryai.studio"]` 下（用于 `<webview>` Origin 隔离的反向域名 `id`、多语言 `displayName` 与可选多语言 `description`、`logo`/`icon`、`category`、`defaultPrompt`、`privacyPolicyURL`、`termsOfServiceURL`、`releaseNotes`、`update`、`permissions`、`optionalPermissions`、`network`、`activationEvents`、`entry`、`views`、`contributes`、`requiresContracts`）。`com.cherryai.studio/` 目录仅存放被 `plugin.json` 引用的代码、HTML、语言包与静态资源。声明 `update.url` 时要求顶层 `version` 为合法 SemVer。
- **标准子集投影与故障隔离**：包内的 `skills/` 与 MCP 配置分别投影注册到 Cherry 现有的 Skills 与 MCP 运行时，并标记 `sourcePluginId`，使 `Settings > Plugins` 中的启用、禁用、清除数据和卸载能够原子回收其贡献的 Skills 与 MCP Server。`${PLUGIN_DATA}` 映射到 `feature.plugins.data/<pluginId>`（与可随清缓存清理的 `feature.plugins.cache/<pluginId>` 及永不自动清理的 `feature.plugins.user_assets/<pluginId>` 严格区分）。所有包内路径均校验不逃逸包根目录，单个 skill 或 MCP 失败局部降级且不影响同包其他组件。
- **多生态入口探测、富展示自动补全与 MCP 三格式归一化**：
  - 主清单探测依次检查：（1）根目录 `plugin.json`（`agent-plugins.org` v1.0.0），（2）回退 `.codex-plugin/plugin.json`、`.antigravity-plugin/plugin.json`、`.claude-plugin/plugin.json`、`.cursor-plugin/plugin.json` 或 `.workbuddy-plugin/plugin.json`，（3）无 `plugin.json` 且仅有根目录 `manifest.json` 时走历史 `.miniapp` 兼容分支。
  - 当便携 `plugin.json` 缺少 UI 展示字段（`displayName`、`logo`、`category`、`defaultPrompt`、`privacyPolicyURL`、`termsOfServiceURL`）时，加载器优先读取 `extensions["com.cherryai.studio"]`，再自动从同包内已存在的兄弟生态清单补全（如 `.codex-plugin/plugin.json` 的 `interface`、`.antigravity-plugin/plugin.json` 的 `displayName`/`logo`/`suggestedPrompts`、`.cursor-plugin/plugin.json` 的 `logo`、`.claude-plugin/plugin.json` 的 `privacyPolicyUrl`），从商店安装时还可叠加商店索引元数据。不支持的客户端私有 hooks/LSP 跳过并上报诊断。
  - MCP 发现按优先级只取首个命中的文件以避免重复注册：`mcp.json`（`streamable-http` / `stdio` / `sse`）、`.mcp.json`（将 `"http"` 归一化为 `streamableHttp`，缺省 `type` 时自动推断）以及 `mcp_config.json`（将 `serverUrl` 归一化为 `streamableHttp`）。
- **MiniApp 延后迁移备忘**：MiniApp 始终属于运行在独立 Electron `<webview>` 分区中的前端视图，不迁入后端 `@cherrystudio/sandbox` 进程。将 `.miniapp` 包格式从独立根 `manifest.json` 升级为单一 `plugin.json`（`extensions["com.cherryai.studio"].views`）的工作延后实施，期间通过历史根 `manifest.json` 兼容分支保留既有 MiniApp 身份、存储与已授予叶子权限。

### 5. 执行、沙盒与 Electron IPC

可信内置实现可以同进程执行。信任来自宿主控制的分发策略，不来自 manifest 布尔值。执行开销按策略层级扩展（`O(k)` 个 OS 进程，常规使用 `k = 1`），而非按已装插件数量线性起进程（`O(n)`）：

| 层级 / 桶 | 进程开销 | 隔离边界 | 适用贡献 |
|---|---|---|---|
| 声明式（纯数据） | 0 进程、0 Worker、0 webview | 仅静态 schema 校验，不执行代码 | 纯数据 LLM/WebSearch 提供商目录与协议方言、主题与图标包、语言包、Skills（`SKILL.md`）、静态提示词/规则/助手/智能体定义、声明式远程 MCP 配置、快捷键/预设包 |
| Bucket 0（可信内置） | 0 额外进程（主进程 / 渲染进程同进程） | 宿主控制的分发信任策略 | 第一方内置 React slot、内置提供商、内置 Pi Durable 扩展 |
| 前端视图宿主（隔离 UI） | 0 后端进程（按插件隔离的 `<webview>` partition） | Electron `<webview>` partition、不透明源、三层断网与 `webContents.id` 发送方鉴权 | 独立 MiniApp、MCP Apps、第三方内联/面板/页面/文件预览自定义 UI |
| Bucket 1（共享沙盒 JS Extension Host） | `O(1)`：1 个 `@cherrystudio/sandbox` 进程 + 每活跃插件独立 `worker_threads`（空闲可回收至 0） | OS 沙盒（`network: 'deny'`、`write: []`、只读 `pluginsRoot`）+ 可信 `ExtHostSupervisor` 主线程 + 每插件独立 V8 Isolate `Worker`（`MessagePort` 身份盖章与 `resourceLimits`） | 常规第三方 JS 插件：走 `brokered` HTTP 的提供商（LLM/OCR/Memory/WebSearch）、智能体工具、异步策略 hooks、Local Agent CLI 协议解析器 |
| Bucket 2..k（独占沙盒进程） | `O(k)`：每类不同 OS 策略独占 1 个 `@cherrystudio/sandbox` 进程 | 独立 OS 沙盒实例（`@microsoft/mxc-sdk@1.1.0`：macOS Seatbelt、Windows 11 24H2+ ProcessContainer、Linux Bubblewrap） | 非 JS 可执行程序（Python 或原生二进制）、需要 OS 级文件读写（如工作区目录）、`network: { mode: 'proxy', targets }` 或显式申请 `isolation: 'dedicated'` |

声明式纯数据包不执行任何代码，即使宿主机器不支持 OS 沙盒也保持可用。第三方后端宿主通过内置 Electron 可执行文件（`ELECTRON_RUN_AS_NODE=1`）加载解包在 ASAR 外的宿主引导代码来运行 JavaScript；Python 或原生二进制在 Bucket 2..k 中复用同一 `SandboxManager` stdio JSON-RPC 协议。平台不支持或宿主前置条件缺失时，可执行第三方后端插件必须明确失败，绝不静默退回同进程执行。

在 Bucket 1 内部，受信任的 `ExtHostSupervisor` 主线程独占连接 Cherry 主进程的唯一多路复用 stdio JSON-RPC 通道（采用类 VS Code `ProxyIdentifier` 逻辑路由），并为每个活跃插件派生独立 `worker_threads.Worker` 与专属 `MessagePort`。每条出站 RPC 帧都由 `ExtHostSupervisor` 强制打上已核验的 `pluginId` 与 `generation`，防止插件 A 在共享 stdio 管道上冒充插件 B。每个 `Worker` 拥有独立 V8 堆、事件循环、裁剪后的模块加载器和 `resourceLimits.maxOldGenerationSizeMb`（父进程启动时不得传全局 `--max-old-space-size` 以免覆盖 Worker 限额），因此单个插件死循环、泄漏或 OOM 只终止该插件的 `Worker`，不拖垮同沙盒内的其他插件。`worker_threads` 是宿主内的故障、堆与身份隔离边界，不是防 V8 0-day 漏洞的内核边界；对宿主机的 OS 内核隔离由 `@cherrystudio/sandbox` 承担，高特权或策略不兼容插件放入 Bucket 2..k。当 Bucket 1 内没有任何活跃插件时，该共享沙盒进程本身也可在空闲后回收至 0 常驻进程。

双端插件可以在单个包内同时提供 `client`、`server` 和 `shared` schema 入口（借鉴 Paseo），但 `ViewInstance` 与后端 `PluginInstance` 绝不直连，所有通信由主进程路由并校验 `webContents.id`、`instanceId`、`pluginId`、`ownerId` 和 `generation`。

文件授权全部使用互不重叠的独立根目录，以兼容 Windows BaseContainer（不支持 `denyRead`/`denyWrite` 覆盖）：Bucket 1 仅只读挂载 Electron 运行时文件、宿主 supervisor 产物和不可变 `pluginsRoot`，`write: []`（同时规避 macOS 可写目录允许 Unix socket 的暴露面）。由于所有插件的私有存储、用户数据和凭据全部保存在主进程并通过鉴权 RPC 访问、不存放在 `pluginsRoot` 内，新装插件无需重启 Bucket 1 即可加载，也不会泄露兄弟插件的私有状态。显式暂存目录或工作区文件授权仅存在于 Bucket 2..k。大文件输入（如 OCR 文件）通过限定范围的只读路径或宿主暂存句柄跨边界传递，不用 base64 塞入 JSON-RPC 参数。

manifest 声明的网络访问把目标来源与传输模式分开：

- **目标来源**：静态公网 `hosts`（精确主机名，禁止通配符，安装时审批、更新时做差量比对）；动态 `connectionEndpoints`（每次调用按用户配置的 `Connection` `baseUrl` 动态解析，避免提供商为了自定义端点去申请全网通配）；显式本地回环目标（默认拒绝，仅允许来自显式用户连接配置或精确端口授权，永不暴露 Cherry 自身回环服务，如 MCP OAuth 回调与 trace bridge）。
- **默认 `brokered` 模式**：沙盒在 macOS、Windows 和 Linux 上统一运行于 `network: { mode: 'deny' }`，出站 HTTP 与流式请求走宿主 RPC（`host.network.fetch` / `host.network.stream`，可选绑定至 guest `globalThis.fetch`）。主进程统一执行 manifest/连接白名单、Cherry 的 `ProxyService`、SSRF 私网过滤（保留 `198.18.0.0/15` 以兼容 fake-IP 代理）、禁设头过滤、`credentials: 'omit'`、禁止重定向和宿主侧 `Connection` 凭据注入，让第三方代码不接触原始 API Key。
- **可选 `proxy` 模式**：面向无法替换 `fetch` 的原生/Python SDK，在 Bucket 2..k 中使用 `packages/sandbox` 的实例级回环代理白名单。该模式无法隐藏原始凭据，在不支持 proxy 模式的平台上显式失败。

SDK 隐藏 Electron 传输，不隐藏能力差异。双端插件分别导出 `./contract`（可选，供跨插件消费的纯 SPI 类型与 `ProviderToken`）、`./shared`（纯类型与 `@orpc/contract` 路由契约）、`./server`（`defineServerPlugin({ id, setup(ctx) })`，跑在 Main 或沙盒）与 `./ui`（`defineUiPlugin({ id, setup(ctx) })`，跑在 Renderer），各端零跨环境导入。跨进程通信完全复用 Cherry 现有的 `IpcApi`（不新增原生 Electron IPC 通道、不改动 `src/preload/ipc.ts`，也不按业务域膨胀宿主 IPC 路由表），统一经通用插件 RPC 漏斗（`plugin.rpc.call`、`plugin.rpc.cancel`、`plugin.event`）承载 oRPC `IpcApiLink` / `RPCHandler`，由 `PluginRegistryService` / `PluginHostService` 路由到插件注册的 oRPC 契约处理器（Renderer 侧仅用 `import type` Proxy 客户端，零 Zod 运行时打进 Renderer 包）；面向宿主能力的调用则走独立且与领域无关的 Host API 受控通道（`plugin.host.call`、`plugin.host.cancel`、`plugin.host.progress`），与本地服务端插件共享同一套主进程领域路由与 oRPC 校验。公共调用全异步、传递校验后的值或限定句柄，在本地与沙盒宿主间共享取消、结构化错误和流语义（`eventIterator` / `AsyncIterable`），绝不暴露原始 `ipcRenderer` 或无限制 `IpcApi`。插件间严禁直接导入对方实现，跨插件协作一律经由宿主托管的 `ProviderToken` 查询（`ctx.getProviders(token)`）完成，可选插件停用时平滑降级。

激活保持惰性：静态 manifest `contributes` 在不启动进程或 Worker 的前提下渲染 UI 入口，仅当命中对应 `activationEvent` 时才启动插件 `Worker`（或 Bucket 2..k 独立沙盒，借鉴 VS Code）。激活仅在必要初始化成功后发布贡献；失败时回滚已获取资源。更新与配置变更通过有界排空窗口让在途流收尾（`retireWait`，借鉴 Magpie），同时把新请求路由到新代次；安全撤权优先于排空，立即终止旧 `Worker` 或沙盒。反复崩溃触发按插件维度的熔断并展示故障状态，不陷入无限重启循环。后台工作必须显式声明，不能成为关闭最后一个窗口的意外结果。

#### 插件生命周期状态与数据留存策略

将**安装态**（宿主持久化）与**运行实例态**（启用状态下按单调递增 `generation` 追踪）分离：

- **安装态**：`installed-enabled`（内置插件默认此态；外部插件经校验与权限同意后进入）、`installed-disabled`（内置与外部插件均支持停用；内置插件不支持卸载）、`updating`（暂存新包、比对权限/主机差量、原子切换修订并保留一份回滚快照）以及 `uninstalling` → `uninstalled`（仅外部插件）。
- **运行态**（仅在 `installed-enabled` 下存在）：`dormant`（仅加载静态声明，零 Worker 与沙盒进程） → `activating`（执行 `setup(ctx)`，失败回滚至 `faulted`） → `active`（注册项全部托管在宿主 `DisposableStore` 下） → `draining`（更新/重载的 `retireWait` 排空期）或 `faulted`（熔断并展示手动重试） → `disposed`。

**Disable（停用）**、**Clear Data（清除数据）** 与 **Uninstall（卸载）** 的数据留存严格按数据所有权分四类处理（对齐 [MiniApp 打包文档](../../../../docs/dev/references/mini-app/packaging.md) 与 [MiniAppRuntimeService](../../../../src/main/features/miniApp/runtime/MiniAppRuntimeService.ts)）：

| 数据类别 | 典型例子 | Disable（停用） | Clear Data（清除数据） | Uninstall（卸载，仅外部插件） |
| --- | --- | --- | --- | --- |
| 用户外部资产与宿主核心数据 | Git 仓库、Worktree 目录、分支与提交、Agent 会话与消息、用户导出文件 | **绝对保留** | **绝对保留** | **绝对保留**（卸载绝不删用户磁盘代码、worktree 或聊天记录） |
| 宿主领域卫星配置（第 1 层表） | `vcs_worktree_binding`（会话 worktree 与 `targetBranch`）、`code_hosting_account`（登录凭据与连接） | **保留**（重新启用无缝恢复，无需重绑或重登） | 仅由对应域显式操作（如登出或移除 Worktree）触发，不随通用清缓存误删 | **立即撤销并删除插件凭据与授权**；历史会话的工作区路径保持只读保留，不破坏已有会话 |
| 插件私有存储与缓存（第 2、3 层） | `plugin_kv`、`plugin_entity_state`、私有 `storage`/`file` 目录、`<webview>` partition/cookies、插件 `Cache`（`TurnVcsSnapshot`、`ChangeReviewState`、PR 缓存）、活动日志 | **保留**（停止读写与 UI 展示） | **全部清空**（保留安装包与权限授权） | **默认全部清空**，连同包目录、安装记录与授权一并清理（想保留数据暂不使用应选 **Disable** 而非 Uninstall） |
| 运行期注册与权限授权 | UI Slot、Hooks、ContextKeys、Commands、Worker/沙盒进程、`CapabilityGrant` | **立即释放运行态**；保留授权 | 保留授权；运行态按需重建 | **全部撤销授权并立即终止运行态** |

卸载必须严格按防“僵尸写回”顺序执行：**Quiesce**（拒绝新调用并推进 `generation` 围栏，阻止卸载前发起的延迟异步写回在删库后复活数据） → 终止实例与进程（`DisposableStore` + 优雅停机/超时强杀） → 撤销授权与插件凭据 → 清空 `plugin_kv`、`plugin_entity_state`、私有文件、`<webview>` partition、缓存与活动日志 → 删除包目录与安装记录。

`packages/sandbox` 的核心基础升级（把 `stdio` RPC 流量从累计 `outputBytes` 解耦、缓冲前入站帧校验与可配置 `RpcLimits`、`notify`/`on`、信用背压流式传输、`sandbox.hello`/`sandbox.ready` 握手、遵循 `stopGraceMs` 的 `sandbox.shutdown`、带 `outcome` 的结构化 `RpcError` 以及不传全局 `--max-old-space-size` 的 `SandboxService.createNodeSpec`）已在 [沙盒插件宿主基础](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md) 落地。交付 Unit B 前，`PluginHostService` 仍需在此传输层之上实现 Bucket 1 的 `ExtHostSupervisor` 多路复用层（`pluginId`、`generation`、通道 ID）和每插件 `worker_threads` 生命周期。

### 6. 宿主业务能力暴露（Capability Broker）

把 Cherry 自身的业务能力暴露给插件调用，采用的是**宿主能力代理（Host Capability Broker）/ 传输无关门面**配合 **IoC 处理器注册**模式，而非环境权限（Ambient Authority）。业务领域服务（`AiService`、`KnowledgeService`、`WebSearchService`、`OcrInferenceService`、`AgentSessionRuntimeService`）向共享的 `CapabilityRouter` 注册薄适配处理器，不向插件交付原始服务实例或数据库句柄。同一份能力实现、同一份 schema 和同一条门控记录，同时服务第一方同进程插件（Bucket 0）、第三方前端视图（`<webview>`）和第三方后端沙盒（Bucket 1 与 Bucket 2..k）。

推广 MiniApp 的 [bridge](../../../../src/main/features/miniApp/runtime/bridge.ts) 与单一真源 `MINI_APP_METHODS` 表，每次“插件调用宿主”的能力请求都必须经过五步 **Capability Gate**：

1. **宿主侧不可伪造的身份绑定**：调用方身份仅由宿主判定（`<webview>` 认 `webContents.id`，Bucket 1 认 `ExtHostSupervisor` 通过专属 `MessagePort` 盖章的 `pluginId` + `generation`，Bucket 2..k 认 `SandboxManager` 的 `instanceId` + `ownerId`），绝不采信请求载荷自报身份。
2. **静态声明与叶子权限核验**：方法归类为 `grant`（可声明、可撤销的叶子权限）、`sibling`（随同命名空间任一已授权叶子放行的自省方法）或 `none`（环境读取与自取消）；manifest 通配符仅在授权确认时展开，永不落库。
3. **资源作用域收敛**：操作绑定到限定作用域的句柄（如当前绑定的 `sessionId`、用户显式授权的 `knowledgeBaseId` 或插件私有存储命名空间），不开放无限制全库扫描。
4. **配额、限流与 `CallLease` 代次围栏**：统一执行并发、体积、视图可见性预算和单调代次校验，防止正在静止或已被撤权的插件完成迟到写入。
5. **结构化错误脱敏与活动审计**：使用已知框架错误码加开放领域错误码（对齐 [IpcError](../../../../src/shared/ipc/errors/IpcError.ts)，内部错误剥离宿主堆栈与路径），并在活动日志中记录有界审计元数据。

Cherry 按三档渐进开放宿主业务能力：

| 层级 | 命名空间 | 典型操作 | 作用域与安全约束 |
|---|---|---|---|
| 第一档：基础平台能力（由 MiniApp 奠基） | `app.*`、`storage.*`、`file.*`、`network.*`、`notification.*`、`clipboard.*` | 宿主信息/语言/权限读取、插件私有 KV、插件私有文件与弹窗导出、代理 HTTP/流式请求、通知、剪贴板 | `storage`/`file` 按插件隔离；`network` 绑定 manifest `hosts` + `connectionEndpoints`；`clipboard` 要求前台焦点 |
| 第二档：Cherry AI 与产品能力 | `ai.*`、`search.*`、`ocr.*`、`knowledge.*`、`memory.*`、`ui.*` | 调用用户已配置模型对话与向量化（已有 `ai.chat`）、统一 Web Search/OCR、知识库检索、受限记忆读写、宿主代渲染弹窗/通知/QuickPick | 复用 Cherry 已配置提供商、计费与用量归因，不暴露原始 API Key；`knowledge.*` 与 `memory.*` 需按具体资源 ID 显式授权；`ui.*` 为声明式宿主交互，不暴露 DOM |
| 第三档：上下文限定敏感能力 | `session.*`、`workspace.*`、`mcp.*` | 读取当前绑定会话的只读摘要/选区、经用户确认插入草稿/产物、经受控链路调用已授权 MCP 工具 | 仅注入给明确绑定到特定会话或工作区的视图/工具；默认只读，任何写入或外部副作用需用户确认 |

明确禁止向第三方插件暴露：原始 `DbService`、无限制 `DataApi`/`IpcApi`/`ipcRenderer`、跨插件存储或全量会话历史扫描、原始 API Key（除非显式申请并获批原始凭据能力）、绕过智能体工具审批、修改安全偏好，或调用 Cherry 内部回环端点。

### 7. 智能体执行与扩展点

Pi Durable 拥有内置循环与持久执行。文件声明的智能体（借鉴 Eve）把目录约定映射到 Cherry 现有模块：`instructions.md` 和 `skills/` 静态编译为提示词/技能绑定，不执行代码；`subagents/` 编译为嵌套 Pi Durable 定义；`schedules/` 绑定到 `SchedulerService`；`channels/` 绑定到 `ChannelManager`；`memory/` 绑定到用户拥有的 Memory 连接；自定义 `tools/` 或动态 TypeScript hooks 在 `@cherrystudio/sandbox` 内执行。凭据和用户设置属于连接或实例，不属于可分发的智能体文件。

Local Agent adapter 为 Pi CLI、Claude Code、Codex 等外部引擎拥有发现、启动配置、原生协议处理、输入确认、审批、取消和可用的恢复行为。优先使用原生结构化协议，而非终端文本解析。公共转录不意味着输入或恢复语义相同。外部引擎保留自己的原生循环，不自动包装进 Pi Durable。对于第三方 CLI 适配器，协议解析和工具结果归一化运行在 `network: 'deny'` 的 `@cherrystudio/sandbox` 内，而在用户工作区拉起外部 CLI 二进制属于需要用户显式同意的宿主托管特权操作。

适配器包也可以提供结构化工具结果转换与预览贡献。解析与展示仍然分离：解析产生带原生身份的已校验事实，展示消费这些事实。公共模型无法表达原生功能时，保留版本化命名空间详情；配套预览缺失时提供通用回退。

Skills、MCP 配置、hooks 和原生插件包都是可组合贡献。静态包目录约定（`plugin.json` 加 `skills/`、`agents/`、`rules/`、`mcp_config.json`、`hooks.json`，借鉴 Antigravity）支持零代码执行检查、安装期自动命名空间隔离（`<plugin-id>`）和离线严格校验。原生加载委派给选定 CLI；可移植导入只转换已验证语义，并报告已转换、需要配置、仅原生可用或不支持的组件。hook 同名不能证明兼容。

Pi Durable extension 是内置执行的深度扩展 API。同步事务折叠保留在 Pi Durable 进程内；第三方沙盒插件通过宿主代理扩展接入，仅开放可序列化的异步边界（工具、轮次/请求/工具策略 hooks、斜杠命令）。策略 hooks 返回不可变决策（`allow`、`deny`、`modify`），而非原地修改共享 JS 对象（改造 OpenCode 的 hook 模型以适配跨进程 RPC），且不在每个流式 token 上跨 stdio 同步回调。观察 hook、有序转换和策略决策应分开。观察失败可以隔离；必要的策略决策不能在超时时静默允许执行。hook 不能提高用户权限。

持久工作记录定义修订及相关插件摘要。恢复必须保留对应代码或进行显式迁移。外部副作用需要幂等键、结果记录或结果未确定状态（由 RPC `outcome` 事实与 Pi Durable 重放安全标注支撑）；重启不能证明副作用没有发生。

### 8. Provider 契约

宿主维护模型、记忆、OCR、搜索和智能体等提供商各自的调用语义。安装、配置和诊断可以共享。避免通用无类型的 `execute(kind, payload)`。VCS 和代码托管的协作由[领域插件](../../implemented/feature/2026-12-03-git-github-plugins.md)定义，不向宿主的提供商枚举逐项追加插件类型。

提供商定义与用户连接、单次请求选择分开。声明式目录可以复用已有协议，不需要可执行代码。认证支持显式 `auth` 扩展点（借鉴 OpenCode 与 VS Code `AuthenticationProvider`），同时尽可能使用宿主拥有的凭据引用与代理凭据注入；需要原始凭据的插件必须显式申请该能力。替换插件不能覆盖用户连接配置。

### 9. 包、SDK API 契约、版本与发布

运行环境限制与业务归属是两个独立维度。下表描述目标设计，尚未导出的路径不能作为插件依赖。

本地与沙盒宿主共同遵守六条 API 不变量：所有公共调用全异步并仅传可序列化 DTO 或限定句柄；`AbortSignal` 与 `AsyncIterable`（`eventIterator`）是一等公民；`CallContext` 仅承载宿主注入且不可伪造的本次调用控制元数据（`signal`、`pluginId`、`generation`、可选 `requestId`/`idempotencyKey`），业务目标参数（`sessionId`、`workspacePath`、`repoKey`）显式写在强类型入参而非全局环境对象上；错误对齐 Cherry 的开放 `IpcErrorCode` 模式（已知框架常量加 `| (string & {})` 支持业务错误码，跨进程剥离内部堆栈）并附 RPC `outcome`；钩子采用按领域分治的强类型 Hook Token，把执行语义（`observe`、`transform`、`collect`、`policy`）编码在 Token 类型中而不维护全局大 Map；校验与 Schema 交换采用 Standard Schema（`StandardSchemaV1` / `StandardJSONSchemaV1`，对齐 oRPC 与 `@ai-sdk/provider-utils`），避免强绑单一 Zod 大版本且确保零 Zod 运行时进入 Renderer 包。

作者编写带完整类型推导的 `cherry.plugin.ts`（`defineManifest(...)`），而不是手写原始 JSON。构建 CLI（`cherry-plugin build`）根据声明的 `contributes` 自动推导隐式 `activationEvents`，强制检查 `client`/`server`/`shared` 导入隔离，在产物包根生成不可变静态 `manifest.json`，并生成插件私有的命令/设置/RPC 字面量类型。安装与运行期 Cherry 仅读取静态 `manifest.json`，绝不执行 `cherry.plugin.ts`。manifest 声明身份、包版本、宿主/API 兼容范围、平台、静态 `contributes`、`activationEvents`、可选执行入口、网络声明和请求权限。贡献类别与执行位置分开；纯数据包或纯页面包不启动后端。精确 JSON schema 和归档后缀仍待确定；示例不能被视为稳定 ABI。

相对已校验包根目录解析声明的入口。激活前拒绝路径越界、符号链接逃逸、不支持的入口和不兼容的必需契约。查看元数据不 import 代码。发布产物预构建、不可变并验证完整性（客户端不运行 `npm install` 或任意生命周期脚本），配合 `versions.json`（借鉴 Obsidian）记录插件版本到 `minHostVersion` 的映射，让旧版 Cherry 自动选择最新兼容版本。发布者身份验证与完整性验证分开，不能自动授予同进程信任。

分别跟踪包版本、API 兼容性、运行时特定兼容性和插件数据 schema。仅有 SDK 类型不能证明运行时兼容。固定安装产物与原生运行时要求。更新先暂存并校验候选版本、比较权限与网络主机、静止或排空受影响实例，再原子切换选定修订。持久化更新意图（复用 MiniApp 的日志模式），让崩溃恢复选择一致版本。代码回滚不能逆转不兼容的数据迁移；保留活跃持久任务需要的旧代码，并在激活前定义数据恢复策略。

#### 拟议 SDK API 形状（草案，未冻结）

业务客户端通过宿主注入。第三方调用仍需逐次授权，不能凭导入 SDK 获得权限。

| 子路径 | 运行目标 | 导出内容 |
|---|---|---|
| `@cherrystudio/plugin-sdk` | 全环境（`shared/`，无 Node 或 React） | 公共类型、开放 `PluginErrorCode` 与 `PluginError`、`RpcOutcome`、`Disposable`/`DisposableStore`、`@standard-schema/spec` 辅助 |
| `@cherrystudio/plugin-sdk/server` | Bucket 0、Bucket 1 `Worker`、Bucket 2..k 沙盒 | `defineServerPlugin`、`ServerPluginContext`、`CallContext`、强类型 Hook Token 工厂（`define*Hook`）、oRPC 路由注册与宿主能力客户端 |
| `@cherrystudio/plugin-sdk/server/session` | 同 `/server` | 会话生命周期 Hook Token（`sessionBeforeCreateHook`、`sessionCreatedHook`） |
| `@cherrystudio/plugin-sdk/server/provider` | 同 `/server` | `llm`、`memory`、`ocr`、`web-search`、`local-agent` SPI 与 `ProviderAuthHook` |
| `@cherrystudio/plugin-sdk/api` | 按激活实例绑定的客户端和类型，无 React 依赖 | Agent、工作区和文件命令，详见[客户端设计](../../implemented/architecture/2026-12-17-agent-plugin-client.md) |
| `@cherrystudio/plugin-sdk/server/agent` | 同 `/server` | `AgentToolDefinition`、领域 Hook Token（`agentTurnBeforeHook`、`agentTurnAfterHook`、`agentContextProviderHook`、策略钩子）、`PolicyHookDecision`、斜杠命令 |
| `@cherrystudio/plugin-sdk/server/agent/acp` | 同 `/server` | 官方 ACP 协议适配辅助层 |
| `@cherrystudio/plugin-sdk/server/usage` | 同 `/server` | 账号配额与计费窗口 `UsageSourceDefinition` |
| `@cherrystudio/plugin-sdk/view` | 隔离 `<webview>` | 向后兼容 `window.cherry`，新增 `slot` 上下文与 `plugin.rpc` |
| `@cherrystudio/plugin-sdk/ui` | 仅仓库内部 Bucket 0 UI 插件（`plugins/*`，不对外发布） | `defineUiPlugin`、`UiPluginContext`、多形态 `SlotRegistry`、`SettingsContribution`、`PluginUiHostProvider`、宿主 UI/oRPC/ContextKey hooks 与 `@cherrystudio/ui` 绑定 |

核心类型、按次上下文、Hook Token 与后端入口（`@cherrystudio/plugin-sdk` 与 `/server`；第一期内置插件仅使用核心生命周期/RPC/Hook/Provider 能力，面向沙盒插件的代理 `storage`/`file`/`network`/`ai`/`knowledge` 客户端随第二期逐步展开）：

```typescript
export const PluginErrorCode = {
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  RATE_LIMITED: 'RATE_LIMITED',
  UNAVAILABLE: 'UNAVAILABLE',
  CANCELLED: 'CANCELLED',
  TIMEOUT: 'TIMEOUT',
  INTERNAL: 'INTERNAL'
} as const

// Aligned with IpcErrorCode: known framework constants + open domain error codes
export type PluginErrorCode = (typeof PluginErrorCode)[keyof typeof PluginErrorCode] | (string & {})

export type RpcOutcome = 'not-dispatched' | 'unknown' | 'response-received'

export interface PluginError extends Error {
  readonly code: PluginErrorCode
  readonly outcome?: RpcOutcome
  readonly data?: unknown
}

export interface Disposable {
  dispose(): void
}

export interface CallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

// Host-verified per-call control metadata only (business targets stay in typed inputs)
export interface CallContext {
  readonly signal: AbortSignal
  readonly pluginId: string
  readonly generation: number
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export type HookMode = 'observe' | 'transform' | 'collect' | 'policy'

export interface HookToken<TInput, TOutput, TMode extends HookMode = HookMode> {
  readonly id: string
  readonly mode: TMode
  readonly __types?: { readonly input: TInput; readonly output: TOutput }
}

export declare function defineObserverHook<TInput>(id: string): HookToken<TInput, void, 'observe'>
export declare function defineTransformHook<TInput, TOutput>(id: string): HookToken<TInput, TOutput | void, 'transform'>
export declare function defineCollectorHook<TInput, TItem>(id: string): HookToken<TInput, TItem | null, 'collect'>
export declare function definePolicyHook<TInput, TPatch = Record<string, unknown>>(
  id: string
): HookToken<TInput, PolicyHookDecision<TPatch>, 'policy'>

export interface ServerPluginContext {
  readonly pluginId: string
  readonly version: string
  readonly logger: ServerPluginLogger
  readonly memoryCache: PluginCacheHandle
  readonly persistCache: PluginCacheHandle
  readonly events: {
    emit<TPayload>(event: string, payload: TPayload, target?: { sessionId?: string }): void
  }
  readonly hooks: {
    tap<TInput, TOutput, TMode extends HookMode>(
      token: HookToken<TInput, TOutput, TMode>,
      handler: (input: TInput, ctx: CallContext) => Promise<TOutput>
    ): Disposable
  }
  // oRPC router mounted under pluginId over IpcApiLink (zero custom RPC framework)
  registerRpcRouter(router: AnyContractRouterImplementation): Disposable
  registerProvider<K extends ProviderKind>(kind: K, def: ProviderDefinitionMap[K]): Disposable
  registerUsageSource(providerId: string, source: UsageSourceDefinition): Disposable
  registerTool(def: AgentToolDefinition): Disposable
  registerCommand(id: string, handler: (ctx: CallContext) => Promise<void>): Disposable
  onDispose(cleanup: () => void | Promise<void>): Disposable
}

export declare function defineServerPlugin(spec: {
  readonly id: string
  setup(ctx: ServerPluginContext): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>
}): ServerPluginModule
```

领域 Hook Token、Provider/智能体契约与 UI / 隔离视图契约（`/server/session`、`/server/agent`、`/ui` 与 `/view`）：

```typescript
export type ProviderKind = 'llm' | 'memory' | 'ocr' | 'web-search' | 'local-agent'

export interface ProviderAuthHook {
  readonly methods: readonly ('api-key' | 'oauth' | 'custom')[]
  resolveHeaders?(input: { connectionId: string }, ctx: CallContext): Promise<Readonly<Record<string, string>>>
  refresh?(input: { connectionId: string }, ctx: CallContext): Promise<void>
}

export interface AgentToolDefinition<TInput = Record<string, unknown>> {
  readonly name: string
  readonly description: string
  // StandardSchemaV1 / StandardJSONSchemaV1 or explicit jsonSchema() (aligned with @ai-sdk/provider-utils)
  readonly inputSchema: StandardSchemaV1<unknown, TInput>
  readonly replaySafety: 'read-only' | 'idempotent' | 'unsafe'
  readonly visibility?: readonly ('model' | 'app')[]
  execute(input: TInput, ctx: CallContext): Promise<{
    text: string
    structured?: { kind: string; version: number; payload: unknown }
  }>
}

export type PolicyHookDecision<TPatch = Record<string, unknown>> =
  | undefined
  | { readonly action: 'allow' }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'modify'; readonly patch: TPatch; readonly reason?: string }

// Domain-owned Hook Tokens (defined in /server/session and /server/agent, never in a global map)
export const sessionBeforeCreateHook = defineTransformHook<
  { workspacePath: string; options: Readonly<Record<string, unknown>> },
  { workspacePath?: string; metadata?: Record<string, unknown> }
>('session.create.before')

export const agentContextProviderHook = defineCollectorHook<
  { sessionId: string; workspacePath: string },
  { id: string; content: string; priority?: number }
>('agent.context.provide')

// Renderer entry (@cherrystudio/plugin-sdk/ui, internal Bucket 0 only)
export declare function defineUiPlugin(spec: {
  readonly id: string
  setup(ctx: UiPluginContext): void
}): UiPluginModule

export interface CherryViewApi {
  readonly slot: {
    getContext<T = unknown>(): Promise<{
      placement: 'inline' | 'panel' | 'page' | 'file-preview'
      kind: string
      version: number
      payload: T
      theme: 'light' | 'dark'
      locale: string
    }>
    onContextChange<T = unknown>(listener: (next: { kind: string; version: number; payload: T }) => void): Disposable
    requestResize(heightPx: number): void
  }
  readonly plugin: {
    rpc: {
      call<I, O>(method: string, input: I, opts?: CallOptions): Promise<O>
      stream<I, O>(method: string, input: I, opts?: CallOptions): AsyncIterable<O>
    }
  }
}
```

构建产物生成的静态 `manifest.json` 示例（由 `cherry.plugin.ts` 编译并自动推导隐式 `activationEvents`；纯数据包省略 `entries`）与 `versions.json`：

```json
{
  "id": "com.example.tavily",
  "name": { "en": "Tavily Search", "zh": "Tavily 搜索" },
  "description": { "en": "Web search provider and result preview.", "zh": "网页搜索提供商与结果预览。" },
  "version": "1.2.0",
  "minHostVersion": "2.1.0",
  "apiVersion": 1,
  "platforms": ["desktop", "mobile"],
  "isolation": "shared",
  "entries": {
    "server": "dist/server.mjs",
    "view": "dist/view/index.html"
  },
  "activationEvents": [
    "onProvider:com.example.tavily.search",
    "onToolPreview:web_search:1"
  ],
  "contributes": {
    "providers": [{ "id": "com.example.tavily.search", "kind": "web-search", "name": "Tavily" }],
    "toolPreviews": [{ "kind": "web_search", "version": 1, "placement": "inline", "entry": "dist/view/index.html" }],
    "settingsSchema": {
      "type": "object",
      "properties": { "searchDepth": { "type": "string", "enum": ["basic", "advanced"], "default": "basic" } }
    }
  },
  "permissions": ["network.fetch", "storage.get", "storage.set"],
  "optionalPermissions": ["ui.notify"],
  "network": {
    "mode": "brokered",
    "hosts": ["api.tavily.com"],
    "connectionEndpoints": ["provider:com.example.tavily.search"]
  }
}
```

```json
{
  "1.2.0": "2.1.0",
  "1.1.0": "2.0.0"
}
```

### 10. 交付与验证顺序

| 单元 | 具体范围 | 验证边界 |
|---|---|---|
| A | 一个工具预览领域，明确模型、slot 所有者和内置贡献 | 前后用户可见结果相同；停用/回退与依赖检查 |
| B | 同一提供商契约与共享 `CapabilityRouter` 经过本地与 `@cherrystudio/sandbox` 宿主 | 数据/错误/取消/流语义相同；真实 IPC、Capability Gate、网络代理与进程失败检查 |
| C | 共享视图模型中的打包 MiniApp 与 MCP App | 保留既有数据/授权；真实 Electron 焦点、导航与销毁 |
| D | 文件声明的 Pi Durable 智能体与一个 Local Agent CLI adapter | 原生身份、输入、流、审批与重启证据 |
| E | 版本化安装与更新 | 打包产物、权限/主机变更、激活失败与崩溃恢复 |

每个单元以证据结束，再扩展下一步范围。不先迁移所有 UI 功能或建立市场。交付 Unit A 与开放宿主代渲染 UI/主题插件前的工程前置项，包括加固 `@cherrystudio/ui` 的行为与布局契约（消除 renderer 对弹窗、浮层、按钮与复合组件的临时覆写）及落地极薄的 `@cherrystudio/plugin-sdk/ui` slot 契约。Unit B 方面，`packages/sandbox` 的 RPC/lease/proxy 升级与无头 `SandboxService` 拆分已落地（`#26176`、`#26177`）；交付 Unit B 前剩余的前置工程项为实现 Bucket 1 `ExtHostSupervisor` 多路复用，并将 `1 个共享沙盒 + N 个 worker_threads` 与已实测的 64.6 MiB 单沙盒基线做对比基准。实现 Spec 还必须在交付相关单元前确定首批公共 slot ID、精确 wire/schema 版本、原生依赖打包和数据迁移策略。本文不授权也不声称完成实现。

### 11. 证据与参考取舍

本次讨论检查的 Cherry 源码已同步至 `5f5de7552992`（含已合入的 `#26176` 与 `#26177`）。现有依据包括 [沙盒插件宿主基础](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md)、[Sandbox 架构](../../../../docs/sandbox/architecture.md)、[SandboxManager](../../../../packages/sandbox/src/host/SandboxManager.ts)、[Sandbox 策略](../../../../packages/sandbox/src/backends/mxc/policy.ts)、[Sandbox lease](../../../../packages/sandbox/src/backends/mxc/lease.ts)、[Sandbox RPC peer](../../../../packages/sandbox/src/rpc/peer.ts)、[SandboxService](../../../../src/main/services/SandboxService.ts)、`SandboxDiagnosticsService`、[MiniApp bridge](../../../../src/main/features/miniApp/runtime/bridge.ts)、[MiniApp 网络能力](../../../../src/main/features/miniApp/capabilities/network.ts)、[MiniApp manifest](../../../../src/shared/types/miniAppManifest.ts)、[DESIGN.md](../../../../DESIGN.md)、[packages/ui 组件导出](../../../../packages/ui/src/components/index.ts)、[Renderer 架构](../../../../docs/dev/references/architecture/renderer.md)、[CommandContextKeyProvider](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx)、[QuickPanel 类型](../../../../src/renderer/components/QuickPanel/types.ts)、[运行时契约](../../../../packages/agent-runtime/README.md)、[Pi Durable 集成](../../../../packages/agent-runtime-pi-durable/README.md) 和 [提供商所有权](../../../../docs/dev/references/ai/provider-state-ownership.md)。这些说明可复用的所有者，不代表提议系统已通过验收。

#### DeepSeek Harness（Cordis）评估

DeepSeek Harness 几乎把整个应用都构造成 `@deepseek-ai/cordis` 插件（`name`、`inject`、`apply`），运行在统一的微内核上下文中。它的核心优势是层级化 `scope` 与 `ctx.effect()` 副作用链式卸载：当某个插件卸载、热重载或失去 `inject` 依赖时，Cordis 会按逆序自动执行注册的清理函数，并级联卸载所有依赖它的子作用域与 UI slot。

这种模式对从零构建、单一信任域的微内核极为灵活，但整体架构并不适合 Cherry Studio，原因有四点：

1. **单堆信任前提与跨进程隔离冲突**：Cordis 的 `inject` 和副作用链式卸载默认所有插件共享同一个可信 JS 堆与活对象引用。Cherry 必须把不可信第三方代码隔离在 `@cherrystudio/sandbox`（OS 进程 + JSON-RPC）和 `<webview>`（不透明源 + IPC）之外，活上下文对象和同步级联清理无法跨越这些边界。
2. **级联卸载与故障隔离、权威领域状态冲突**：在 Cordis 里，上游服务卸载会向下级联拆掉所有依赖它的插件和作用域。在 Cherry 里，权威业务领域（SQLite、Pi Durable 会话、用户连接、在途流）归长期存活的 `BaseService` 所有；停用、升级或崩溃的插件必须被限制在宿主回退、`retireWait` 排空和 `CallLease` 代次隔离之内，不能级联拆毁无关会话或核心 UI。
3. **存量 Electron 代码库与从零重写成本**：Cherry 已有 `serviceRegistry.ts` 中的百余个服务、SQLite/DataApi/IpcApi 和 Pi Durable。把核心业务全部重写成“万物皆插件”会带来巨大的无收益迁移成本，还会模糊内部模块与稳定公共插件 API 的界限。
4. **动态 `inject` 依赖树与静态可审查清单冲突**：Cherry 需要在执行任何第三方代码前静态审查 manifest（`contributes`、`activationEvents`、权限与网络主机差量），并在主进程中保持确定性的 Electron `Phase`/`@DependsOn` 启动与停机顺序。

Cherry 只吸收 DSH 中与自身边界兼容的两项思想：**实例级局部作用域清理**（单个 `PluginInstance` 或 `ViewInstance` 停用时自动清理其自身的注册、订阅和子 slot，不做跨领域级联卸载）以及**无 React 客户端可观察模型**与带显式回退的类型化 `SlotMap` UI 容器分离。

#### VS Code Extension Host 评估

VS Code 将所有本地桌面扩展汇聚到一个 Extension Host 进程（`LocalProcessExtensionHost`，在现代 Electron 中迁移至 `utilityProcess.fork` + `MessagePort`），把单 Node/V8 进程约 30–50 MB 的基准内存税压成 `O(1)` 而非 `O(n)`。在一条多路复用通道上，对称的 `MainThread*` 与 `ExtHost*` 经 `RPCProtocol` 和类型化 `ProxyIdentifier`（`$` 前缀异步方法与 `CancellationToken`）通信，由 `ExtHostExtensionService` 驱动惰性 `activationEvents`，由 `NodeModuleRequireInterceptor` 拦截并包装 `vscode` API。

原样照搬 VS Code Extension Host 会违背 Cherry 的四项要求：

1. **`utilityProcess` 不是 MXC OS 沙盒**：VS Code 扩展直接继承宿主机用户全部权限；Cherry 必须经 `@cherrystudio/sandbox`（`ELECTRON_RUN_AS_NODE=1`）拉起共享 JS 宿主，由 Seatbelt/ProcessContainer/Bubblewrap 约束进程。
2. **共享 V8 Isolate 无法防 RPC 调用者冒充**：在无进程内隔离的共享 stdio 管道上，插件 A 可伪造插件 B 的 `pluginId` 或读取插件 B 内存中的载荷。
3. **噪声邻居故障半径大**：单个插件同步死循环或内存泄漏会卡死或打爆整个宿主，拖垮全部同行扩展（VS Code 因此不得不配套 Extension Bisect）。
4. **OS 权限并集膨胀**：OS 文件授权和 `network: 'proxy'` 白名单按进程生效，把高特权插件与普通插件放进同一进程会让无关插件顺带获得额外权限。

Cherry 保留 VS Code 的 `O(1)` 共享宿主多路复用经济学（`ProxyIdentifier` 路由、静态 `contributes`/`activationEvents`、`Disposable` 订阅、API 裁剪注入与按插件指标），并用 **Bucket 1**（1 个最小权限 `@cherrystudio/sandbox` 进程 + 可信 `ExtHostSupervisor` 主线程 + 每插件 `worker_threads` 独立 V8 Isolate、`MessagePort` 身份盖章与 `resourceLimits`）加 **Bucket 2..k** 独占 OS 沙盒补齐上述四项短板，同时用零进程的**声明式纯数据包**承接无需代码执行的贡献。

#### OpenCode 评估

OpenCode（`anomalyco/opencode`）运行在 HTTP/SSE Server（Bun + Hono）与解耦的 TUI/GUI 客户端上。其插件架构包含两代形态：经典钩子函数 `(input: PluginInput) => Promise<Hooks | void>`，接收 `{ client, project, worktree, directory, serverUrl, $ }` 并返回 `config`、`event`、`tool`、`tool.execute.before`/`after`、`chat.message`、`chat.params`、`permission.ask` 与 `auth`；演进中的多端形态通过单包 `exports` 导出 `.`、`./tui`、`./gui-experimental` 与 `./rpc`，并在内部 Effect 运行时之外专门提供标准 Promise SDK（`packages/plugin/src/promise/` 与 `Plugin.define({ id, setup(ctx) })`）。

OpenCode 有五项设计适合 Cherry 直接借鉴：

1. **内部框架与公共 SDK 隔离**：外部插件 API 保持纯标准 TypeScript、`Promise` 与 `AbortSignal`，不泄漏 Cherry 的 `BaseService`、DI 装饰器、Drizzle 或 Pi Durable 内部实现。
2. **克制的智能体循环拦截点**：聚焦高频位置（`tool`、`tool.execute.before`/`after`、`chat.params`、`event`），不暴露脆弱的内部细碎状态钩子。
3. **独立的提供商 `auth` 钩子**：将 OAuth/SSO 登录与令牌刷新从推理协议中剥离，与 Cherry 的 `ProviderDefinition` 与 `Connection` 分层一致。
4. **预配置宿主 `client` 的反向调用体验**：向插件提供类型化领域客户端调用宿主能力（在 Cherry 中替换为受控的 Capability Broker 客户端）。
5. **单包多端 `exports`**：在同一个包内统一管理服务端、UI 与共享 `./rpc` 契约。

OpenCode 有六项假设不符合 Cherry 的桌面多插件安全模型：

1. **无 OS 沙盒的环境权限**：直接把 `Bun.$`、真实工作区路径与全量 `OpencodeClient` 交给第三方代码。
2. **启动期动态 `bun install` npm 包**：缺少不可变 SHA-256 校验，存在依赖生命周期脚本风险，且在弱网或离线环境下拖垮启动。
3. **原地修改共享钩子对象**：直接改写 `output.args` 或 `params` 无法跨越 `@cherrystudio/sandbox` JSON-RPC 边界，也难以审计多插件串联的变更归属。
4. **审批钩子提权风险**：允许第三方代码在 `permission.ask` 中静默返回 `allow` 会绕过用户同意；Cherry 策略钩子只能收紧或返回不可变 `allow`/`deny`/`modify` 提案，且超时 fail-closed。
5. **同进程串行 `Plugin.trigger` 缺少故障隔离**：单个插件阻塞或崩溃会拖垮核心 Server；经典 `Hooks` 对象也缺少显式释放与代次排空。
6. **缺少声明式纯数据层与惰性 `activationEvents`**：启动即执行模块代码，无法零代码审查权限，也不适配 Bucket 1 惰性激活经济学。

#### Paseo 评估

Paseo（`getpaseo/paseo`）是与 Cherry 多智能体工作区形态最接近的开发环境。每个插件包含极简的 `paseo-plugin.json` 和编译期强制隔离的三段运行时边界：`index.server.ts`（Daemon 托管的 Node 子进程，提供 `server/provider`、`server/acp`、`server/usage` 子路径与 `zod`）、`index.client.tsx`（在客户端内运行的 React Native UI，通过 `useRpc` 和 WebSocket 订阅通信）以及运行时中立的 `shared/` schema。前后端入口都导出极简的 `contribute(ctx)` 函数并返回清理回调，单条注册返回独立取消句柄。

Paseo 有五项机制适合直接吸收到 Cherry：

1. **编译期强制 `client`/`server`/`shared` 导入隔离**：在插件打包与离线校验阶段直接阻断后端引用 UI 或前端引用 Node，而不只靠文档约定。
2. **带版本与 schema 的时间线渲染器（`addTimelineRenderer({ kind, version, schema, Component })`）**：把后端产出的结构化事实与按 `(kind, version)` 匹配的渲染器解耦，版本不匹配或校验失败时自动回退到宿主基础卡片（直接契合 Unit A 工具预览）。
3. **按智能体业务域拆分的后端子路径 SDK（`server/acp`、`server/usage`）**：提供官方 ACP 适配子路径可替代仓库中数十个重复的 `agent-runtime-*-acp` 包装包，用量来源贡献点可自然对接账号配额追踪。
4. **正交的三段式 `subject.operation.position` Hook 命名**（如 `agent.turn.before`、`workspace.create.after`）：便于静态权限映射、排序与检索。
5. **高频智能体 UI 槽位清单**：侧边栏条目、工作区/智能体面板、输入框胶囊与附件来源、命令中心操作，可直接作为 Cherry 首批公开 `SlotMap` ID 的参考。

Paseo 有四项假设不符合 Cherry：

1. **官方明示的无沙盒全信任模型**：后端子进程直接继承宿主机用户全部权限并要求用户自行审计源码；Cherry 必须坚持 `@cherrystudio/sandbox` 加五步 Capability Gate。
2. **第三方 React 组件直接挂载到宿主 UI 树**：缺少前端隔离；Cherry 仅允许 Bucket 0 第一方内置使用宿主 React `SlotMap`，第三方 UI 走宿主代渲染的声明式槽位或隔离 `<webview>` 视图。
3. **每插件独立 Daemon 子进程（`O(n)` 扩展）**：Cherry 把常规 JS 后端汇聚到 `O(1)` Bucket 1（`@cherrystudio/sandbox` + `worker_threads`），仅对 OS 策略不兼容的插件使用 Bucket 2..k。
4. **极简清单缺少静态 `contributes`、`activationEvents`、叶子权限与网络声明**：无法在不执行代码的情况下渲染入口、做安装/更新权限差量审批，也无法承载零进程的声明式纯数据包。

#### Obsidian 评估

Obsidian 证明大众桌面 Electron 应用可通过预构建零 `npm install` 产物（`manifest.json`、`main.js`、可选 `styles.css`）、`versions.json` 宿主版本兼容矩阵、三层定制分层（CSS 片段、零 JS 主题、可执行插件）、实例内 `Component` 父子自动清理树（`onload`/`onunload`/`addChild`/`registerEvent`）、按业务名词分组的 API（`vault`、`fileManager`、`metadataCache`）、宿主代理 `requestUrl()`（绕开 CORS）、`loadData()`/`saveData()`、风格统一的 `PluginSettingTab`、`isDesktopOnly` 平台标记以及 `MarkdownPostProcessor` 代码块扩展，支撑数千社区插件生态。

Obsidian 有四项设计不符合 Cherry 的跨进程安全模型：

1. **未沙盒化的 Electron 渲染进程执行**：社区插件继承宿主完整用户权限；Cherry 强制执行 `@cherrystudio/sandbox`（Bucket 1 / Bucket 2..k）与 `<webview>` 双隔离。
2. **直接操作宿主 DOM 与 OOP 继承（`containerEl`、`extends Plugin`）**：界面改版即失效、存在渲染到宿主提权风险且无法跨进程；Cherry 采用 `defineServerPlugin`/`defineUiPlugin`、宿主声明式 `@cherrystudio/ui` 控件与隔离 `<webview>` 视图。
3. **全局环境权限 `this.app` 与明文 `data.json` 存密钥**：插件常把原始 API Key 明文存入可见目录；Cherry 按次注入最小宿主校验 `CallContext`（业务目标写在强类型入参中），密钥留在主进程 `Connection` 记录中。
4. **缺少 `activationEvents` 的启动急切加载**：拖慢启动并阻塞 UI 线程；Cherry 采用静态 `contributes`、惰性 `activationEvents` 与 Bucket 1 `worker_threads`。

| 参考 | 已检查证据与设计影响 |
|---|---|
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/web-client.md) | 吸收无 React 客户端模型、`@cherrystudio/plugin-sdk/ui` 极薄 slot 注册表与渲染解耦；不采用 Cordis 的“万物皆插件”跨服务级联卸载，不新造大杂烩 `packages/ui-slots`，也不把所有内部 UI 域拆成 25 个以上 `packages/ui-*` 微包。 |
| [DSH 模型选择器](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-model-selection/src/client/index.ts) | 命令与输入框贡献共享一个会话模型目录。用具体功能证明共享状态所有权。 |
| [DSH Script Realm](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/script-realm-iframe/README.md) | 同源 iframe 保留引用，并明确不是恶意代码隔离。不能将模块隔离误认为安全隔离。 |
| [VS Code](https://code.visualstudio.com/api/extension-capabilities/overview) | 吸收 `O(1)` 共享 Extension Host 池化、`ProxyIdentifier` 多路复用、静态 `contributes`、隐式惰性 `activationEvents`、`Disposable` 订阅、`AuthenticationProvider` 隔离和禁止访问主 DOM；以 `@cherrystudio/sandbox` + `worker_threads` + Bucket 2..k 加固，不采用无沙盒单 Isolate 进程。 |
| [Obsidian](https://docs.obsidian.md/Plugins/Getting+started/Build+a+plugin) | 吸收预构建单包发布、`versions.json` 宿主版本兼容映射、零 JS 主题/纯数据分层、实例级 `Component` 清理树、按业务名词分组的 API、宿主代理 HTTP（`requestUrl`）与按 key 匹配的 Markdown 代码块预览 slot；不采用无沙盒渲染进程执行、直接改写 DOM 与明文 `data.json` 存密钥。 |
| [Paseo](https://github.com/getpaseo/paseo/blob/410151911271fedcbd386177ce2bca9e359daf44/public-docs/plugins/reference.md) | 吸收编译期 `client`/`server`/`shared` 隔离、`(kind, version, schema)` 渲染器、`server/agent/acp` 与 `server/usage` 子路径、`subject.operation.position` Hook 命名和经主进程路由的类型化 RPC；不采用无沙盒 `O(n)` 子进程与第三方 React 直接挂载宿主 UI。 |
| [OpenCode](https://github.com/anomalyco/opencode/blob/544ff79bf1f8ce5ab4d35986f2eade0c6cc59796/packages/plugin/src/promise/plugin.ts) | 吸收纯 Promise 公共 SDK 隔离内部框架、`Plugin.define({ setup(ctx) })` 清理、聚焦工具 hooks（改造成跨 RPC 的不可变决策返回值）与独立提供商 `auth` 钩子；不采用原地改写共享对象和无沙盒加载 npm 插件。 |
| [Magpie](https://github.com/yetone/magpie/blob/31e09dc58831be1ba59b020d078f3cf071c968b5/docs/subsystems/plugin-runtime.md) | 吸收纯 JSON 返回值请求钩子（`onRequest` 与尽力通知 `onResponse` 分离）、`retireWait` 优雅排空、宿主熔断、并发预算以及 UI/后端分开授权；不采用主进程内嵌第三方中间件脚本引擎。 |
| [Antigravity MCP Apps](https://antigravity.google/docs/mcp-apps/) | 吸收约定目录布局、安装期自动命名空间隔离、离线严格校验、`ontoolresult`/`callServerTool` 加对模型隐藏的 `visibility: ['app']` UI 专用工具和多位置 MCP App 视图（`inline`、面板、`page`、文件预览）；范围扩展到独立 UI slot 与提供商，不止于智能体包。 |
| [Eve](https://vercel.com/eve) | 吸收文件系统优先的智能体目录约定，映射到 Pi Durable、`SchedulerService`、`ChannelManager` 和 `@cherrystudio/sandbox`；不采用同进程无沙盒直接执行用户 `.ts` 文件。 |

外部文档读取于 2026-12-02 的设计讨论。仓库引用固定版本，在线文档可能变化。单沙盒 `ELECTRON_RUN_AS_NODE=1` 基线实测数据（温冷启动中位数 93.7–187.7 ms、空闲 RSS 中位数 64.6 MiB、8 MiB 流吞吐 175–466 MiB/s、优雅停机 21.0–82.0 ms）已记录在 [沙盒插件宿主基础](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md)；多 Worker 的 Bucket 1（`1 个共享沙盒 + N 个 worker_threads`）RSS 基准与插件互操作套件仍待补测。

## Alternatives considered

- 在现有功能 import 外增加全局插件管理器：不采用，因为状态与生命周期仍耦合，内置功能绕过公共接入点。
- 每个模块都做成独立发布插件：不采用，因为完整内部边界不要求独立分发。
- 把 Cherry 每个内部 renderer 业务域拆成 25 个以上 `packages/ui-*` workspace 微包（纯 DSH 前端布局），或新造混合 Command/Menu/QuickPanel/Slots 的大杂烩 `packages/ui-slots`：不采用，因为微包推高包数量与串行 typecheck 成本，而大杂烩包会混杂已在 `src/renderer/` 各归其位的子系统；改为仅维护单一契约包 `packages/plugin-sdk`（内置极薄 `/ui` slot 子路径），真正的内置插件物理隔离在 `plugins/*`，核心非插件域收口在 `src/renderer/features/<domain>/`。
- 围绕 Cordis 风格的“万物皆插件”微内核和跨服务副作用链式卸载重写 Cherry（DSH）：不采用，因为单堆活引用无法跨越 OS/webview 隔离边界，级联卸载会波及权威业务状态与无关会话，且重写百余个存量 Electron 服务成本高而无用户收益。
- 为每个已装第三方插件独占一个 OS 沙盒进程（`O(n)` 进程扩展）：不采用，因为重复 Node/V8 基线会让桌面内存随插件数量线性膨胀；常规 JS 插件汇聚到 `O(1)` Bucket 1（`@cherrystudio/sandbox` + 每插件 `worker_threads`），仅对 OS 策略不兼容的插件使用 Bucket 2..k 独占沙盒。
- 所有第三方插件在无进程内隔离的单 V8 Isolate 中共享运行（纯 VS Code 模式）：不采用，因为共享同一 V8 堆与同一 stdio 管道的插件可以冒充 `pluginId`、通过死循环或 OOM 拖垮同宿主插件，并扩大 OS 级权限范围。
- 启动期动态执行 `npm`/`bun install` 并使用无沙盒环境权限的可变同进程 hooks（OpenCode 模式）：不采用，因为动态装包破坏不可变完整性校验与离线启动稳定性，环境级 shell 与全量 client 破坏桌面隔离，且原地改写共享对象无法安全跨越沙盒 RPC。
- 在 Electron 渲染进程直接执行第三方插件并开放原始 DOM（Obsidian 模式），或为轻量菜单/下拉/工具栏/QuickPanel 条目挂载 `<webview>`：不采用，因为渲染进程裸奔破坏安全隔离，而每个小控件起 `<webview>` 会破坏内存、焦点与键盘导航；改为宿主渲染声明式/数据驱动控件，仅在复杂自定义视图场景使用隔离 `<webview>`。
- 只使用声明式 UI：不能满足任意页面和丰富预览；组合宿主渲染贡献与隔离视图。
- 所有页面都经过 MCP：不采用，因为静态打包页面不需要 server；把 MCP Apps 适配为一种视图来源。
- 将完整 Pi Durable 对象暴露为通用智能体 API：不采用，因为 CLI 引擎保留原生语义，同步 SQLite 折叠也无法原样跨越沙盒。
- 将独立 Node 进程当作沙盒：不采用，因为没有强制 OS 限制（`@cherrystudio/sandbox`）时，特权宿主访问仍然存在。
- 把 OS 级 `network: { mode: 'proxy' }` 作为第三方插件唯一联网通道：不采用，因为尽管 `packages/sandbox` 已在 macOS 上豁免 `198.18.0.0/15` 并支持可选 `upstreamProxyUrl`，Windows 和 Linux 仍保持 fail-closed（`POLICY_UNSUPPORTED`），且 `proxy` 模式仍无法在不暴露原始密钥的情况下做宿主凭据注入；默认采用 `network: 'deny'` 加宿主代理 HTTP，`proxy` 保持可选。

## Acceptance criteria

以下验证所有者是模块职责，不是人员分配。所有标准均待验证；文档检查不能满足运行时标准。

- AC1 — 一个内置工具预览可通过声明的贡献移除或替换，无需修改 UI 容器，且宿主回退仍可用 (verification: renderer; owner: UI composition)
- AC2 — 两个窗口观察同一智能体会话时共享权威事实，不重复创建后端提供商，也不因关闭一个视图而取消工作 (verification: Electron; owner: session and view hosts)
- AC3 — 同一提供商 fixture 经本地与 `@cherrystudio/sandbox` 宿主产生等价的值、错误、流结束和取消行为，不依赖共享可变对象 (verification: unit and Electron; owner: execution hosts)
- AC4 — 不可信产物不能读取未声明文件、访问其他插件状态、使用拒绝的网络路径或冒充调用者；不支持的平台拒绝该隔离模式 (verification: packaged artifact on supported operating systems; owner: capability boundary)
- AC5 — 停用或撤权阻止新的未授权调用，移除贡献，释放所属订阅，并拒绝过期代次消息 (verification: Electron; owner: plugin lifecycle)
- AC6 — 现有 MiniApp 身份、持久数据和已授予叶子权限在迁移后保留，新增权限不被隐式授予 (verification: populated installation migration and Electron; owner: installation)
- AC7 — 打包页面和 MCP Apps 在声明位置使用限定范围的上下文工作，不支持的宿主扩展产生明确兼容结果 (verification: Electron with real packaged/MCP fixtures; owner: view adapters)
- AC8 — 文件定义的智能体通过 Pi Durable 运行，Local Agent CLI fixture 保留原生会话身份、输入确认、审批和可用恢复语义，且不依赖预览渲染 (verification: real runtime integration; owner: Agent integration)
- AC9 — 恢复使用已记录的定义/插件修订，不盲目重复结果未确定的外部副作用 (verification: crash/reopen integration; owner: durable execution)
- AC10 — 无效路径、不兼容契约和损坏产物在代码执行前失败；更新中崩溃留下可恢复的一致安装，不进行无支持的数据回滚 (verification: packaged artifact; owner: installation)
- AC11 — 原生插件导入报告不支持的组件和 hook 语义，不静默把同名视为等价 (verification: compatibility fixtures; owner: native import adapters)
- AC12 — 中英文描述相同的提议边界，链接已检查来源，并区分未验证选择与已交付行为 (verification: docs gate and semantic review; owner: Spec author)

## Risks

`packages/sandbox` 基础升级与无头 `SandboxService` 拆分已落地（见 [沙盒插件宿主基础](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md)），单沙盒 `ELECTRON_RUN_AS_NODE=1` 的空闲 RSS 实测值（中位数 64.6 MiB）证实按插件独占进程的 `O(n)` 模式不可扩展。实现 `ExtHostSupervisor` 多路复用并实测 `1 个共享沙盒 + N 个 worker_threads` 的 RSS 与冷启动延迟，仍是敲定 Bucket 1 空闲回收和 Worker 内存预算的前置工作。在 Bucket 1 内，`worker_threads` 隔离堆、事件循环与 RPC 身份，但不是防 V8 0-day 漏洞的内核边界，也不限制 `maxOldGenerationSizeMb` 之外的原生外部缓冲区分配，且任何全局 `--max-old-space-size` 参数都会静默覆盖 Worker 堆上限。当前 MXC 后端不强制执行 OS 级 `memoryBytes` 或 `processCount` 配额，对脱离进程组的后代报告 `tree: 'unverified'`，且依赖 Windows 11 24H2+ BaseContainer 或带非特权 user namespace 的 Linux Bubblewrap 0.5.0+。隔离视图同样带来焦点、尺寸、无障碍和资源成本，需要真实 Electron 测量。

过多 slot 或 SDK 抽象可能冻结偶然形成的内部结构。在加固 `@cherrystudio/ui` 组件契约之前就开放宿主代渲染 UI 协议或纯数据主题插件，会把 renderer 侧的 `className` 局部覆写固化进公共 UI 适配层并破坏主题一致性。先从具体消费者开始，只对公共契约版本化。协议归一化可能丢失原生语义；保留明确的不支持/未知状态及命名空间详情。持久版本固定会保留旧产物，使更新复杂。公开发布前必须明确权限撤销、任务收尾和数据迁移的优先级。
