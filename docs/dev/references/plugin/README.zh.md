---
description: VCS 和 GitHub 插件如何声明宿主提供的模块、插件自身的依赖和开发工具
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - plugins/github/vite.config.ts
  - plugins/github/build.mjs
  - plugins/github/plugin.json
  - plugins/github/src/server/official.ts
  - plugins/github/src/server/reviewMcp.ts
  - plugins/github/src/server/surfaces.tsx
  - plugins/github/src/page.html
  - packages/plugin-sdk/src/server/index.ts
  - src/main/services/plugins/HostedMcpServer.ts
  - src/main/ai/mcp/hostedMount.ts
  - plugins/github/src/slots.ts
  - packages/plugin-sdk/src/server/surfaces.ts
  - src/shared/utils/pluginSurfaces.ts
  - src/shared/utils/pluginWorkerSlots.ts
  - src/renderer/components/plugins/surfaceModule.tsx
  - plugins/github/src/worker/ReviewSummary.tsx
  - packages/plugin-sdk/src/ui/scope.ts
  - packages/plugin-sdk/src/ui/query.ts
  - packages/plugin-sdk/src/server/cache.ts
  - packages/plugin-sdk/src/worker/index.ts
  - packages/ui/src/components/primitives/portal-container.tsx
  - src/main/services/plugins/registerBuiltinPlugins.ts
  - src/main/services/plugins/pluginPersistCache.ts
  - src/main/services/plugins/SurfacePublication.ts
  - src/renderer/services/SurfaceWorker.ts
  - src/renderer/components/plugins/versionControl/addVersionControls.tsx
  - plugins/vcs/plugin.json
  - plugins/vcs/src/server/surfaces.ts
  - plugins/vcs/vite.config.ts
  - src/renderer/services/plugins/pluginUiQuery.ts
  - src/main/features/plugins/PluginManagerService.ts
  - src/main/features/plugins/package/community.ts
  - scripts/official-plugins/trial.sh
  - scripts/official-plugins/trialCheck.mjs
  - scripts/official-plugins/package.ts
  - scripts/official-plugins/registry.ts
---

# 插件依赖

[English](README.md) | 中文

给 [VCS](../../../../plugins/vcs/package.json) 或 [GitHub](../../../../plugins/github/package.json) 插件引入模块时，先判断运行时由谁提供。

## 所有权与防腐层（Ownership & ACL）

- **插件 SDK 契约（`packages/plugin-sdk`）**：拥有封闭的宿主子路径导出与 React 插件作用域（`packages/plugin-sdk/src/ui/scope.ts`），确保 `src/shared`、`src/ui` 与 `src/server` 与禁止的运行时或宿主导入保持隔离。
- **版本控制插槽**由 [Git](../../../../plugins/vcs/src/server/surfaces.ts) 选择控件、文案、顺序和设置项。[渲染进程](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) 将控件绑定到声明它的插件的 RPC 客户端。停用插件后，宿主移除相应入口。
- **外部插件包与技能管理器（`src/main/features/plugins/PluginManagerService.ts`）**：负责 `plugin.json` 发现、预览与授权绑定（发起者、访问摘要、提交哈希与 TTL）、包路径越界校验、官方插件激活以及 MCP/技能投影（`src/main/features/plugins/projection/`）。
- **宿主共享 UI 上下文（`packages/ui/src/components/primitives/portal-container.tsx`）**：通过必需的 `peerDependencies` 提供共享 React Portal 与 UI 上下文，而非由各插件各自打包副本。

## 选择依赖字段

| 字段 | 适用场景 | 示例 |
| --- | --- | --- |
| `peerDependencies` | 插件接入宿主提供的运行时或上下文。 | `react`、`@cherrystudio/plugin-sdk`、`@cherrystudio/ui` |
| `dependencies` | 插件在内部使用该库，可以自行选择兼容版本。 | `lucide-react`、`swr`、`@tanstack/react-virtual`、`zod` |
| `devDependencies` | 插件在本地开发、类型检查或测试时需要该包。 | TypeScript、Vitest、本地测试用的 React |

[Git 构建](../../../../plugins/vcs/vite.config.ts)打包 `zod`，只将宿主 SDK 声明为 peer。渲染进程通过[控件契约](../../../../plugins/vcs/src/contract/controls.ts)复用 RPC 类型、事件和表单校验。Git 命令和仓库操作由插件服务端执行。

插件自行在清单中声明业务依赖。跨插槽共享查询、事件和存储时，使用[插件 SDK](../../../../packages/plugin-sdk/README.md)。宿主统一校验激活代次与缓存代次，负责失效和淘汰。

## 宿主如何加载插件

Git 和 GitHub 可从[签名目录](publishing.md)分别安装，需要官方安装器和宿主 SDK `^1.0.0`。远程 PR 页面可独立使用。分支、变更、工作树和差异需要启用 Git。[升级迁移](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql)保留路径和会话，将归属明确的工作树交给 `cherry.git`。Git 激活时，[分叉恢复](../ai/agent-session-fork.md#publication-and-failure-cleanup)按同样的规则重试待执行的回滚。安装后需重新配置 Git。

[插件管理器](../../../../src/main/features/plugins/PluginManagerService.ts)在**插件 → 安装插件 → 官方目录**和**检查更新**中列出兼容版本。确认前先查看权限。新安装的插件默认停用。参见[更新与恢复](publishing.md#verify-an-update)。

[构建脚本](../../../../plugins/github/vite.config.ts)打包私有依赖，宿主提供 SDK 和 GenUI JSX 运行时。GitHub 通过唯一的[服务端入口](../../../../plugins/github/src/server/official.ts)发布设置、操作和摘要。

停用后仍显示已验证的名称、描述和图标。插件包声明[默认值](../../../../plugins/github/src/slots.ts)和[展示位置](../../../../packages/plugin-sdk/README.md#publish-a-standalone-badge)。用户需重新选择快捷入口和徽标。已有仓库保留在原处。

服务端 TSX 在同一份快照中编排徽标、概览的顶部操作和摘要。宿主应用主题并校验 `actionRef`。用 `summaryCount` 显示数量。固定快捷入口需要 `panel` 和 `header.route`。动态顶部操作通过 `SurfaceSnapshot.header` 返回。

声明 `panel` 或 `launchpad` 入口的插件只打包一份自带样式的 `com.cherryai.studio/apps/index.html`。[服务端](../../../../plugins/github/src/server/surfaces.tsx)通过启动项、固定顶部操作或已绑定的动作提供 `route`。宿主校验入口，在隔离的 WebView 中打开已验证的 HTML。[页面](../../../../plugins/github/src/page.html)根据 `/model` 返回的 `route` 切换视图。增加视图无需新增文件或维护路由表。

官方清单拒绝 `native.ui`、渲染进程样式表和 `contributes.mcpServers`。

### 为 Agent 挂载插件的 MCP 工具

启用 GitHub 和 Git，用 `gh` 登录，在指定 Agent 的 MCP 设置里选中 `cherry.github / review`。它和子智能体都能在当前工作区[按编号查询 PR](../../../../plugins/github/src/server/reviewMcp.ts)，无需打开页面。[注册](../../../../packages/plugin-sdk/README.md#register-an-official-mcp-server)不会自动挂载。参见[审批规则](../ai/tool-approval.md#mcp-approval-contract)。

工具、事件、技能、任务、资源和提示词共用一条连接。投递内容、选择技能、插入提示词和预览限长资源时，主进程会核对 Agent 的挂载。处理器按需请求根目录。主进程和渲染进程直接导入 [MCP 类型](../../../../packages/protocol/src/domain/mcp.ts)。插件从 SDK 获取相同的目录和归属类型。连接凭据留在宿主内部。

### 可交互的插件插槽

如需本地筛选，文档应与 `viewProps.summary` 或 `viewProps.header` 一起返回。[GitHub 构建脚本](../../../../plugins/github/build.mjs)把 TSX、React、匹配的 `react-reconciler` 和 [Worker SDK](../../../../packages/plugin-sdk/README.md#add-local-interaction-to-a-slot) 打包在一起。局部 `onClick` 只影响当前挂载实例。宿主按文档绘制业务按钮，要求 ID、标签和 `actionRef` 与文档一致。

`pnpm plugin:schemas <directory>` 生成的契约同时适用于静态包和交互包。所有官方包都要声明 `native.server`。使用 Worker 时，还要在 `hostAccess` 中请求 `ui.worker`，将 `workers.protocol` 设为 `1`，并为各贡献 ID 声明独立模块，路径为 `./com.cherryai.studio/workers/summary.mjs` 或 `./com.cherryai.studio/workers/header.mjs`。

校验包时只检查[协议](../../../../src/shared/utils/pluginWorkerSlots.ts)、路径和代码，不执行插件。激活时，宿主将获批入口与 `setup(ctx)` 注册的插槽和贡献 ID 匹配。绑定固定路由的顶部入口不能使用 Worker。

运行 Worker 需要用户授予 `ui.worker` 权限，还要有与目录序号、插件 ID、版本和归档完整性值匹配的[签名审批](publishing.md)。撤销其中任一项，宿主都会停止 Worker 并恢复静态文档。刷新目录后，已打开的窗口可以恢复获批的 Worker。Worker 无法访问 DOM、Node、预加载桥或插件上下文，审查时仍要考虑浏览器网络和同源存储访问。

每个入口最多 512 KiB，每个插槽的属性序列化后最多 65,536 个 UTF-16 码元，每帧最多 262,144 个码元和 1,024 个投影元素。每个[渲染进程](../../../../src/renderer/services/SurfaceWorker.ts)最多同时挂载八个实例，每个实例每秒最多 60 帧。徽标和固定入口不启动 Worker。未获批准、崩溃、帧无效或等待超出三秒时，服务端文档仍可用。读取失败会禁用动作，折叠区块会终止对应的 Worker。

### 试跑打包后的 GitHub 插件

在 macOS arm64 上从仓库根目录运行以下命令。如果 Electron 缺失或无法打开内存 SQLite 数据库，脚本会运行 `pnpm rebuild:electron`，再检查一次。

```sh
pnpm install
pnpm build:utility-process
bash scripts/official-plugins/trial.sh --verify
```

[试跑构建](../../../../scripts/official-plugins/trial.config.ts)检查宿主产物中是否误打包 Git 或 GitHub 的实现。[回放脚本](../../../../scripts/official-plugins/trialCheck.mjs)先安装 GitHub，在未安装 Git 时验证远程读取，再安装 Git。两个包都要经过取消下载预览、确认安装、从停用状态单独启用的流程。脚本使用本地仓库、模拟的 `gh` 与本地模型服务。崩溃恢复和重启后，已批准的命令总共只写入一条测试记录。

试跑和正式发布共用 `build` 和[清单](../../../../plugins/github/plugin.json)。回放用键盘和鼠标切换筛选，检查焦点是否保留、读取和选择次数是否不变。运行 `bash scripts/official-plugins/trial.sh --static` 可对同一个包暂不签发 Worker 审批。

脚本检查超长 Git 日志、并行取消和登录变更，等待一次后台刷新，再验证设置、启动台、徽标、摘要、代码引用、智能体回合、创建 PR、离线重启和停用。重启后检查分支切换和差异，确认清除数据和卸载后工作树仍保留。截图位于输出的试跑目录下的 `captures/`。省略 `--verify` 可用输出的 `start` 命令手动启动。关闭后可删除 `.context/official-plugins/` 下对应的试跑目录。

## 不变量

- `INV-PLUGIN-01` — `@cherrystudio/plugin-sdk` 仅暴露封闭的宿主自有子路径导出，保持 `src/shared`、`src/ui` 与 `src/server` 与禁止的运行时或宿主导入隔离，并使其直接依赖与 `pnpm-lock.yaml` 保持一致。（执行保障：`packages/plugin-sdk/tests/boundary/dependencies.test.ts`）
- `INV-PLUGIN-02` — 工作区插件包（`plugins/vcs`、`plugins/github`）分别对服务端和可选的 UI 入口执行 TypeScript 类型检查：不允许使用宿主路径别名，服务端入口禁用 DOM 全局对象，UI 入口禁用 Node 全局对象。（执行保障：`plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`、`plugins/github/src/server/__tests__/moduleBoundaries.test.ts`）
- `INV-PLUGIN-03` — `PluginManagerService` 将官方插件安装授权绑定到单个发起者、访问摘要与提交哈希，拒绝过期或已撤销的预览，并拒绝覆盖磁盘上冲突的归档字节。（执行保障：`src/main/features/plugins/__tests__/PluginManagerService.test.ts`）
- `INV-PLUGIN-04` — 插件托管的 MCP 服务器从所属插件投影只读 `sourcePluginEnabled` 字段，在父插件禁用时禁用 UI 启用开关，并在出站 DTO 与服务写入前剥离该只读字段。（执行保障：`src/main/data/services/__tests__/McpServerService.test.ts`）
- `INV-PLUGIN-05` — 社区与官方插件打包渠道保持严格隔离：`--community` 拒绝保留的 `cherry.*`、`builtin.*` 与 `@cherrystudio/*` 命名空间，官方校验拒绝社区压缩包，且两者均不执行包内代码。（执行保障：`scripts/official-plugins/community.test.ts`）
- `INV-PLUGIN-06` — 社区目录锁定拒绝修改已锁定版本的字节，在下架时保留身份绑定而不触发紧急撤销，并将宿主侧社区预览限制为只读、不启用原生执行。（执行保障：`scripts/official-plugins/registry.test.ts`）
- `INV-PLUGIN-07` — 宿主托管的插件 UI 缓存（`useSharedCache`、`usePersistCache`）按 `(pluginId, key)` 隔离状态，通过宿主 `CacheService` 保持 `useSharedCache` 挂载只读，在主进程 `persist-cache.json` 上执行精确 UTF-8 字节上限，并将写入置于宿主 `(generation, cacheEpoch)` 屏障保护之下。（执行保障：`src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`、`src/main/services/plugins/__tests__/pluginPersistCache.test.ts`）
- `INV-PLUGIN-08` — 服务端 `ctx.cache` 在同一插件的所有单例命名空间之间共享单一带外宿主 `cacheEpoch`，维护 L1/L2 内存与持久化一致性，并在不向有界缓存表写入哨兵键的前提下拦截清理前或陈旧的在途提交。（执行保障：`packages/plugin-sdk/tests/unit/cache.test.ts`、`plugins/github/src/server/__tests__/githubAdapter.test.ts`）
- `INV-PLUGIN-09` — 带 Schema 的插件事件（`defineEvents`）在每个边界只执行一次校验并附带 O(N) 结构化可克隆性检查，并驱动由宿主 SWR 运行时承载的 `usePluginQuery` 重新验证，同时具备按插件分区的有界 LRU 淘汰与屏障触发中止。（执行保障：`packages/plugin-sdk/tests/unit/events.test.ts`、`src/renderer/components/plugins/__tests__/PluginQuery.test.tsx`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **将服务端代码引入窗口**会破坏打包边界。使用宿主的 React、SDK 和 [Portal 上下文](../../../../packages/ui/src/components/primitives/portal-container.tsx)，通过[适配器](../../../../src/renderer/components/plugins/versionControl/contract.ts)只导入控件契约的具名导出。
- **依赖未声明的宿主依赖或宿主路径别名**：插件直接导入的每个库都必须声明在自身 `package.json` 中，且禁止使用宿主路径别名、服务端 DOM 全局对象或 UI 端 Node 全局对象。
- **指望 `PluginManagerService` 为 UI 插件解析任意 npm 导入**：外部 UI 扩展通过 `plugin.json` 声明；独立分发的插件必须自行打包内部依赖并显式解析宿主共享模块。
- **绕过预览授权绑定或覆盖冲突归档**：官方插件安装必须校验发起者、摘要与提交锁定，并拒绝覆盖磁盘上不匹配的归档字节。
