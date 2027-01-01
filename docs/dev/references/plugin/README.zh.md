---
description: VCS 和 GitHub 插件如何声明宿主提供的模块、插件自身的依赖和开发工具
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - plugins/github/vite.config.ts
  - packages/plugin-cli/src/vite.ts
  - plugins/github/plugin.json
  - plugins/github/src/server/official.ts
  - plugins/github/src/server/reviewMcp.ts
  - plugins/github/src/server/surfaces.tsx
  - plugins/github/src/ui/GitHubApp.tsx
  - plugins/github/src/server/pageContract.ts
  - plugins/github/src/server/pages.ts
  - plugins/vcs/src/server/worktreeBadge.tsx
  - packages/plugin-sdk/src/page/index.ts
  - packages/plugin-sdk/src/page/react.ts
  - packages/ui/src/diff.tsx
  - packages/plugin-sdk/src/server/index.ts
  - src/main/services/plugins/HostedMcpServer.ts
  - src/main/ai/mcp/hostedMount.ts
  - plugins/github/src/slots.ts
  - packages/plugin-sdk/src/server/surfaces.ts
  - src/shared/utils/pluginSurfaces.ts
  - packages/agent-plugin-format/src/workerSlots.ts
  - src/renderer/components/plugins/surfaceModule.tsx
  - plugins/github/src/worker/ReviewSummary.tsx
  - packages/plugin-sdk/package.json
  - src/renderer/components/plugins/PluginSurface.tsx
  - src/renderer/components/plugins/PluginPage.tsx
  - src/renderer/utils/pluginUi.ts
  - src/renderer/utils/agentPluginSlots.ts
  - src/renderer/hooks/plugins/pluginScope.ts
  - src/renderer/hooks/plugins/agentScope.ts
  - src/renderer/types/plugin.ts
  - src/main/services/plugins/pluginCache.ts
  - packages/plugin-sdk/src/server/cache.ts
  - packages/plugin-sdk/src/worker/index.ts
  - packages/ui/src/components/primitives/portal-container.tsx
  - src/main/services/plugins/registerBuiltinPlugins.ts
  - src/main/services/plugins/pluginPersistCache.ts
  - src/main/services/plugins/SurfacePublication.ts
  - src/renderer/services/SurfaceWorker.ts
  - src/renderer/components/plugins/versionControl/addVersionControls.tsx
  - src/main/features/plugins/package/official/legacyBuiltins.ts
  - plugins/vcs/plugin.json
  - plugins/vcs/src/server/surfaces.ts
  - plugins/vcs/vite.config.ts
  - plugins/github/src/server/githubQueries.ts
  - src/main/features/plugins/PluginManagerService.ts
  - packages/agent-plugin-format/src/community.ts
  - scripts/official-plugins/trial.sh
  - scripts/official-plugins/trialCheck.mjs
  - scripts/official-plugins/package.ts
  - scripts/official-plugins/registry.ts
---

# 插件依赖

[English](README.md) | 中文

给[社区插件](authoring.md)、[VCS](../../../../plugins/vcs/package.json) 或 [GitHub](../../../../plugins/github/package.json) 插件引入模块时，先判断运行时由谁提供。

## 所有权与防腐层（Ownership & ACL）

- **插件 SDK** — [公共入口](../../../../packages/plugin-sdk/package.json)提供服务端注册、领域客户端、GenUI、Worker 运行时和隔离页面支持。桌面 React Provider 留在渲染进程内。
- **版本控制** — [Git](../../../../plugins/vcs/src/server/surfaces.ts) 用 GenUI 发布[工作树徽标](../../../../plugins/vcs/src/server/worktreeBadge.tsx)，并选择控件、标签、顺序和设置。[渲染进程](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx)将通用控件绑定到发布方的 RPC 客户端。禁用插件后，宿主撤下该插件的贡献。
- **外部插件包与技能管理器（`src/main/features/plugins/PluginManagerService.ts`）**：负责 `plugin.json` 发现、预览与授权绑定（发起者、访问摘要、提交哈希与 TTL）、包路径越界校验、官方插件激活以及 MCP/技能投影（`src/main/features/plugins/projection/`）。
- **宿主渲染进程**通过[插槽适配器](../../../../src/renderer/components/plugins/surfaceModule.tsx)将 Server 注册的扩展绑定到 [Agent 插槽](../../../../src/renderer/utils/agentPluginSlots.ts)和[插件作用域](../../../../src/renderer/hooks/plugins/pluginScope.ts)。宿主不从 Git 或 GitHub 导入 React 组件。

## 选择依赖字段

| 字段 | 适用场景 | 示例 |
| --- | --- | --- |
| `peerDependencies` | 宿主在运行时提供服务端所需的模块。 | `@cherrystudio/plugin-sdk` |
| `dependencies` | 插件打包私有库或导入工作区契约。 | `zod`、`@cherrystudio/plugin-vcs` |
| `devDependencies` | 编译、打包或测试插件时使用。 | TypeScript、Vitest，以及打入 GitHub 独立 Worker 的 `react` 和 `react-reconciler` |

[Git 构建](../../../../plugins/vcs/vite.config.ts)打包 `zod`，只将宿主 SDK 声明为 peer。[控件契约](../../../../packages/plugin-sdk/src/shared/versionControl.ts)使用[共享类型](../../../../packages/protocol/src/domain/versionControl.ts)。Git 提供选项、校验输入并执行命令。渲染进程原样回传选中的 ID，并根据发布者的事件刷新受影响的视图。

GitHub [Worker](../../../../plugins/github/src/worker/ReviewSummary.tsx) 使用 `@cherrystudio/plugin-sdk/gen-ui/worker`。[宿主](../../../../src/renderer/components/plugins/PluginSurface.tsx)用 `@cherrystudio/ui/gen-ui` 渲染文档。[WebView](../../../../plugins/github/src/ui/GitHubApp.tsx) 将 React 和 `@cherrystudio/ui` 的公共组件、字体及 CSS 作为构建依赖打包。Git 使用宿主控件和 GenUI。

在 `package.json` 中声明构建依赖，在 `plugin.json` 中声明运行入口和权限。[插件 SDK](../../../../packages/plugin-sdk/README.md) 按插件隔离事件、存储和缓存。

## 宿主如何加载插件

Git 和 GitHub 可从[签名目录](publishing.md)分别安装，需要宿主 SDK `^1.0.0`。从 `v2.2.12` 升级且曾启用内置 Git 或 GitHub 的配置，启动时会自动安装并启用对应官方包（离线重试，卸载不重装）。远程 PR 页面可独立使用。分支、变更、工作树和差异需要启用 Git。[升级迁移](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql)保留路径和会话，将归属明确的工作树交给 `cherry.git`。Git 激活时，[分叉恢复](../ai/agent-session-fork.md#publication-and-failure-cleanup)会重试待执行的回滚。安装后需重新配置 Git。

**扩展 → 插件 → 获取更多**列出[官方版本](../../../../src/main/features/plugins/PluginManagerService.ts)，不兼容版本提示升级客户端，可用更新显示**更新**。详情内本地预览更新日志、元数据和权限（**技术详情**列出版本要求与权限标识）。安装前核对名称、版本和权限；插件默认停用。参见[更新与恢复](publishing.md#verify-an-update)。

[构建脚本](../../../../plugins/github/vite.config.ts)打包私有依赖，宿主提供 SDK 和 GenUI JSX 运行时。GitHub 通过唯一的[服务端入口](../../../../plugins/github/src/server/official.ts)发布设置、操作和摘要。

停用后仍显示已验证的名称、描述和图标。插件包声明[默认值](../../../../plugins/github/src/slots.ts)和[展示位置](../../../../packages/plugin-sdk/README.md#publish-a-standalone-badge)。用户需重新选择快捷入口和徽标。已有仓库保留在原处。

服务端 TSX 在已挂载的插槽间共享一个快照。宿主应用主题并校验 `actionRef`。`summaryCount` 接受数字或只读 GenUI。动态操作使用 `SurfaceSnapshot.header`，固定快捷入口同时声明 `panel` 和 `header.route`。

[`definePluginConfig`](../../../../plugins/github/vite.config.ts) 接收 `server` 和可选的 `workers`、`page`。[CLI](../../../../packages/plugin-cli/src/vite.ts) 校验 Worker 声明，将脚本、CSS 和字体内联到 `com.cherryai.studio/apps/index.html`。

使用 `page: { react: 'src/ui/GitHubApp.tsx' }` 时，CLI 在 SDK 的 WebView 错误边界内挂载[默认导出的组件](../../../../plugins/github/src/ui/GitHubApp.tsx)，组件按 `route` 选择视图。渲染失败时，[宿主](../../../../src/renderer/components/plugins/PluginPage.tsx)取消进行中的动作并提供**重试**。脚本入口自行渲染。

服务端和 WebView 共用[类型契约](../../../../plugins/github/src/server/pageContract.ts)。[SDK](../../../../packages/plugin-sdk/README.md#build-an-isolated-page) 将请求绑定到当前模型。[服务端](../../../../plugins/github/src/server/pages.ts)在读取数据或执行动作前校验方法、输入、路由和目标。

[服务端](../../../../packages/plugin-sdk/README.md#share-reads-and-save-snapshots)在一次激活期间共享 `ctx.query`。[GitHub](../../../../plugins/github/src/server/githubQueries.ts) 写入后让受影响的查询失效。读取器在修订号变化时重新读取。手动刷新使用 `usePageInvalidation`，独立事件使用 [`shouldRefresh`](../../../../plugins/github/src/server/surfaces.tsx)。仅当 `reader.demand` 包含摘要时，[Git](../../../../plugins/vcs/src/server/changesReader.ts) 才与原生控件共享状态和文件读取。

用 `ctx.cache` 保存可丢弃的快照。清除缓存会删除快照并刷新活跃查询，保留草稿、选择和 `ctx.storage` 中用于校验[评审会话](../../../../plugins/github/src/server/pageAgent.ts)访问权限的账号与 PR 关联。清除数据会重置插件状态。

[侧栏徽标快照](../../../../src/main/services/plugins/SurfacePublication.ts)可以跨重启复用。服务端为当前读取验证可跨重启识别的身份后，通过 `reader.setBadgeCacheKey` 启用。宿主为每个插件最多保留 256 条展示数据，有效期最长为 24 小时，按会话、工作区、环境、语言和已验证身份隔离。缓存徽标只读。徽标查询暂时失败时，已验证的预览可以继续显示，其他插槽仍能更新。清除缓存和清除数据也会删除这些快照。

官方包和社区包均拒绝 `native.ui`、渲染进程样式表和 `contributes.mcpServers`。

### 为 Agent 挂载插件的 MCP 工具

启用 GitHub 和 Git，用 `gh` 登录，在指定 Agent 的 MCP 设置里选中 `cherry.github / review`。它和子智能体都能在当前工作区[按编号查询 PR](../../../../plugins/github/src/server/reviewMcp.ts)，无需打开页面。[注册](../../../../packages/plugin-sdk/README.md#register-an-official-mcp-server)不会自动挂载。参见[审批规则](../ai/tool-approval.md#mcp-approval-contract)。

工具、事件、技能、任务、资源和提示词共用一条连接。投递内容、选择技能、插入提示词和预览限长资源时，主进程会核对 Agent 的挂载。处理器按需请求根目录。主进程和渲染进程直接导入 [MCP 类型](../../../../packages/protocol/src/domain/mcp.ts)。插件从 SDK 获取相同的目录和归属类型。连接凭据留在宿主内部。

### 可交互的插件插槽

为降级文档提供 `viewProps.summary` 或 `viewProps.header`。[打包时](../../../../plugins/github/vite.config.ts)包含 TSX、React、配套的 `react-reconciler` 和 [Worker SDK](../../../../packages/plugin-sdk/README.md#add-local-interaction-to-a-slot)。本地 `onClick` 和 `onChange` 只影响当前挂载实例。绑定按钮保留服务端 ID、标签、`actionRef` 和内容顺序。省略子节点可复用[服务端布局](../../../../packages/plugin-sdk/README.md#author-a-genui-document)。

[表单](../../../../packages/plugin-sdk/README.md#bind-a-slot-form-to-an-operation)无需 Worker 即可使用。宿主只提交声明的字段，包括默认值和明确清空的值。服务端再次核验写入目标。行内摘要通过 `summaryInline.hint` 指定主按钮的 `actionRef`。悬浮或聚焦旁边的菜单时，预览保持关闭。Git 打开原生差异视图，全部本地改动通过独立对话框确认。只有用户选择提交操作后才调用 `ctx.model` 生成建议。

`pnpm plugin:schemas <directory>` 生成的契约同时适用于静态包和交互包。所有官方包都要声明 `native.server`。使用 Worker 时，还要在 `hostAccess` 中保留 v1 标记 `ui.worker`，将 `workers.protocol` 设为 `1`，并为各贡献 ID 声明独立模块，路径为 `./com.cherryai.studio/workers/summary.mjs` 或 `./com.cherryai.studio/workers/header.mjs`。

校验包时只检查[协议](../../../../packages/agent-plugin-format/src/workerSlots.ts)、路径和代码，不执行插件。激活时，宿主将已校验的入口与 `setup(ctx)` 注册的插槽和贡献 ID 匹配。绑定固定路由的顶部入口不能使用 Worker。

启用已验签的官方包时，宿主也会启用包内声明的 Worker。签名摘要保留该标记，用户授权列表会省略它。各项宿主操作仍按原有权限校验。[热更新审批](publishing.md#approve-live-updates)只决定能否在运行时替换插件包。Worker 无法访问 DOM、Node、预加载桥或插件上下文，审查时仍要考虑浏览器网络和同源存储访问。

每个入口最多 512 KiB，每个插槽的属性序列化后最多 65,536 个 UTF-16 码元，每帧最多 262,144 个码元和 1,024 个投影元素。每个[渲染进程](../../../../src/renderer/services/SurfaceWorker.ts)最多同时挂载八个实例，每个实例每秒最多 60 帧。徽标和固定入口不启动 Worker。Worker 崩溃、帧无效或等待超出三秒时，服务端文档仍可用。读取失败会禁用动作，折叠区块会终止对应的 Worker。

### 试跑打包后的 GitHub 插件

在 macOS arm64 上用本地测试数据[试跑打包后的插件](publishing.md#run-the-packaged-github-trial)，验证安装、评审、离线重启和工作树保留。

## 不变量

- `INV-PLUGIN-01` — `@cherrystudio/plugin-sdk` 仅暴露封闭的宿主自有子路径导出，保持 `src/shared`、`src/worker` 与 `src/server` 与禁止的运行时或宿主导入隔离，并使其直接依赖与 `pnpm-lock.yaml` 保持一致。（执行保障：`packages/plugin-sdk/tests/boundary/dependencies.test.ts`）
- `INV-PLUGIN-02` — Git 和 GitHub 的服务端与 GitHub Worker 分开做类型检查。两种环境都禁止导入宿主路径别名。服务端没有 DOM 全局对象，Worker 没有 `window` 和 Node 全局对象。（执行保障：`plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`、`plugins/github/src/server/__tests__/moduleBoundaries.test.ts`）
- `INV-PLUGIN-03` — `PluginManagerService` 将官方插件安装授权绑定到单个发起者、访问摘要与提交哈希，拒绝过期或已撤销的预览，并拒绝覆盖磁盘上冲突的归档字节。（执行保障：`src/main/features/plugins/__tests__/PluginManagerService.test.ts`）
- `INV-PLUGIN-04` — 插件托管的 MCP 服务器从所属插件投影只读 `sourcePluginEnabled` 字段，在父插件禁用时禁用 UI 启用开关，并在出站 DTO 与服务写入前剥离该只读字段。（执行保障：`src/main/data/services/__tests__/McpServerService.test.ts`）
- `INV-PLUGIN-05` — 社区与官方插件打包渠道保持严格隔离：`--community` 拒绝保留的 `cherry.*`、`builtin.*` 与 `@cherrystudio/*` 命名空间，官方校验拒绝社区压缩包，且两者均不执行包内代码。（执行保障：`scripts/official-plugins/community.test.ts`）
- `INV-PLUGIN-06` — 社区目录锁定拒绝修改已锁定版本的字节，在下架时保留身份绑定而不触发紧急撤销，并将宿主侧社区预览限制为只读、不启用原生执行。（执行保障：`scripts/official-plugins/registry.test.ts`）
- `INV-PLUGIN-07` — 宿主托管的插件 UI 缓存（`useSharedCache`、`usePersistCache`）按 `(pluginId, key)` 隔离状态，通过宿主 `CacheService` 保持 `useSharedCache` 挂载只读，在主进程 `persist-cache.json` 上执行精确 UTF-8 字节上限，并将写入置于宿主 `(generation, cacheEpoch)` 屏障保护之下。（执行保障：`src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`、`src/main/services/plugins/__tests__/pluginPersistCache.test.ts`）
- `INV-PLUGIN-08` — 每次激活都有独立的 `ctx.query`。清除缓存会拦截仍在执行的旧请求，重置活跃查询，令旧的 `ctx.cache` 句柄失效，并保留持久业务数据。（执行保障：`src/main/services/plugins/__tests__/PluginRegistryService.test.ts`、`plugins/github/src/server/__tests__/surfaces.test.ts`）
- `INV-PLUGIN-09` — 类型化事件在边界校验载荷。Git 先让对应工作区的查询失效，再发出变更事件。GitHub 由查询订阅通知受影响的视图，避免事件再次触发读取。（执行保障：`packages/plugin-sdk/tests/unit/events.test.ts`、`plugins/vcs/src/server/__tests__/refs.test.ts`、`plugins/github/src/server/__tests__/githubAdapter.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **在页面里导入服务端或桌面代码** — 页面契约只做类型导入。运行时绑定使用 `@cherrystudio/plugin-sdk/page`，组件使用 UI 包的公共入口。
- **依赖宿主解析任意 npm 导入**。在插件自己的 `package.json` 中声明直接依赖，并将私有依赖打入包内。Server 和 Worker 都不能使用宿主路径别名。Server 无法访问 DOM，Worker 没有 Node 全局对象和 `window`。
- **期望宿主直接加载外部 React 组件**。在 Server 中调用 `ctx.registerSurfaces` 注册扩展。将交互视图与 Worker 运行时一起打包，独立页面随包提供 HTML。
- **绕过预览授权绑定或覆盖冲突归档**：官方插件安装必须校验发起者、摘要与提交锁定，并拒绝覆盖磁盘上不匹配的归档字节。
