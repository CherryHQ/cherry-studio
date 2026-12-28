---
description: VCS 和 GitHub 插件如何声明宿主提供的模块、插件自身的依赖和开发工具
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - plugins/github/vite.config.ts
  - plugins/github/buildLive.mjs
  - plugins/github/src/server/official.ts
  - plugins/github/src/slots.ts
  - packages/plugin-sdk/src/server/surfaces.ts
  - src/shared/utils/pluginSurfaces.ts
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
  - src/renderer/services/plugins/registerBuiltinUiPlugins.ts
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

给 [VCS](../../../../plugins/vcs/package.json) 或 [GitHub](../../../../plugins/github/package.json) 插件引入模块时，先判断运行时由谁提供。即使应用和插件都用到了同一个库，也不一定要共享实例。

## 所有权与防腐层（Ownership & ACL）

- **插件 SDK 契约（`packages/plugin-sdk`）**：拥有封闭的宿主子路径导出与 React 插件作用域（`packages/plugin-sdk/src/ui/scope.ts`），确保 `src/shared`、`src/ui` 与 `src/server` 与禁止的运行时或宿主导入保持隔离。
- **内置插件注册（`src/main/services/plugins/registerBuiltinPlugins.ts`、`src/renderer/services/plugins/registerBuiltinUiPlugins.ts`）**：注册来自 `plugins/vcs` 的 Git 插件。GitHub 单独分发。
- **外部插件包与技能管理器（`src/main/features/plugins/PluginManagerService.ts`）**：负责 `plugin.json` 发现、预览与授权绑定（发起者、访问摘要、提交哈希与 TTL）、包路径越界校验、官方插件激活以及 MCP/技能投影（`src/main/features/plugins/projection/`）。
- **宿主共享 UI 上下文（`packages/ui/src/components/primitives/portal-container.tsx`）**：通过必需的 `peerDependencies` 提供共享 React Portal 与 UI 上下文，而非由各插件各自打包副本。

## 选择依赖字段

| 字段 | 适用场景 | 示例 |
| --- | --- | --- |
| `peerDependencies` | 插件接入宿主提供的运行时或上下文。 | `react`、`@cherrystudio/plugin-sdk`、`@cherrystudio/ui` |
| `dependencies` | 插件在内部使用该库，可以自行选择兼容版本。 | `lucide-react`、`swr`、`@tanstack/react-virtual`、`zod` |
| `devDependencies` | 插件在本地开发、类型检查或测试时需要该包。 | TypeScript、Vitest、本地测试用的 React |

内置 Git 界面需要以上三个 peer。额外引入一份 SDK 会创建独立的[插件作用域](../../../../packages/plugin-sdk/src/ui/scope.ts)，导致 Hook 读不到宿主提供的上下文。另带一份 UI 库也会丢失 [Portal 上下文](../../../../packages/ui/src/components/primitives/portal-container.tsx)。

插件自行在清单中声明业务依赖。跨插槽共享查询、事件和存储时，使用[插件 SDK](../../../../packages/plugin-sdk/README.md)。宿主统一校验激活代次与缓存代次，负责失效和淘汰。

## 宿主如何加载插件

[应用构建](../../../../electron.vite.config.ts)包含 Git 的[服务端](../../../../src/main/services/plugins/registerBuiltinPlugins.ts)和 [UI](../../../../src/renderer/services/plugins/registerBuiltinUiPlugins.ts)。即使官方目录不可用，Git 仍可使用。要在目录中提供 GitHub，需先[发布兼容的 `cherry.github` 签名版本](publishing.md)。

打开**插件 → 安装插件 → 官方目录**。[插件管理器](../../../../src/main/features/plugins/PluginManagerService.ts)验证目录签名并列出兼容版本。点击**下载**后才获取并校验插件包。查看权限后点击**安装**，取消则丢弃预览。只有在**插件**列表打开开关后，插件服务端才首次运行。

启动时若无法刷新目录，即使上次签名的目录已过期，宿主也可以恢复原先已启用的版本。宿主会重新验证本地安装包、已知的撤销记录和最低安全版本。安装、重新启用和更新都需要有效的目录。如果宿主用过期目录离线恢复了原版本，已批准的更新会留到后续重启时再尝试。

[GitHub 构建](../../../../plugins/github/vite.config.ts)将私有依赖打包进唯一的服务端入口。宿主提供 SDK 和 GenUI JSX 运行时。[服务端](../../../../plugins/github/src/server/official.ts)发布设置、操作和实时摘要。

停用时仍可从清单和已校验的包资源获取名称、说明和图标。插件包声明[插槽默认值](../../../../plugins/github/src/slots.ts)。用户需重新选择快捷入口和徽标。已有仓库仍保留在原处。[插槽 API](../../../../packages/plugin-sdk/README.md#publish-a-standalone-badge) 要求 SDK `^1.2.0`。

插件用服务端 TSX 在同一份快照中编排侧栏徽标、概览的顶部操作和摘要。宿主按当前主题绘制组件并校验 `actionRef`。在声明中指定 `header.route` 可显示固定入口。省略它时，插件可以返回 `SurfaceSnapshot.header`，并用 `summaryCount` 标明摘要条数。

详情页在隔离的 WebView 中显示 `com.cherryai.studio/apps/` 下的本地 HTML。宿主渲染进程不加载插件的 React 入口或样式表。

### 可交互的插件插槽

如需本地筛选，服务端应同时返回静态文档和对应的 `viewProps.summary` 或 `viewProps.header`。在独立入口用 [Worker SDK](../../../../packages/plugin-sdk/README.md#add-local-interaction-to-a-slot) 和 React TSX 编写交互。[GitHub 构建脚本](../../../../plugins/github/buildLive.mjs)把 React、匹配的 `react-reconciler` 和适配器打包在一起。宿主负责绘制控件，局部 `onClick` 只影响当前挂载实例。业务按钮的 ID、标签和 `actionRef` 必须与当前插槽文档一致，宿主按该文档绘制按钮内容。

官方扩展 1.1 要求声明服务端入口，将 SDK 版本范围限制在 `^1.1.0` 内，在 `hostAccess` 中请求 `ui.worker`，并将 `workers.protocol` 设为 `1`。每个插槽都要声明贡献 ID 和独立模块，路径为 `./com.cherryai.studio/workers/summary.mjs` 或 `./com.cherryai.studio/workers/header.mjs`。运行 `pnpm plugin:schemas --worker <directory>` 在本地生成 schema，不影响已发布的 1.0 schema 和社区包。

用户同意安装后，受信任的启动代码还须批准插件 ID 和确切的归档摘要。目前只有隔离试跑提供这项批准。Worker 无法访问 DOM、Node、预加载桥或插件上下文，审查时仍要考虑浏览器网络和同源存储访问。

每个入口最多 512 KiB，每个插槽的属性序列化后最多 65,536 个 UTF-16 码元，每帧最多 262,144 个码元和 1,024 个投影元素。每个[渲染进程](../../../../src/renderer/services/SurfaceWorker.ts)最多同时挂载八个实例，每个实例每秒最多 60 帧。徽标和固定入口不启动 Worker。未获批准、崩溃、帧无效或等待超出三秒时，服务端文档仍可用。读取失败会禁用动作，折叠区块会终止对应的 Worker。

### 试跑打包后的 GitHub 插件

在 macOS arm64 上，从仓库根目录依次运行以下命令。试跑脚本会检查 Electron 能否打开内存中的 SQLite 数据库。如果缺少 Electron 或检查失败，脚本会自动运行 `pnpm rebuild:electron`，再次检查通过后才复制应用。

```sh
pnpm install
pnpm build:utility-process
bash scripts/official-plugins/trial.sh --verify
```

[试跑构建](../../../../scripts/official-plugins/trial.config.ts)检查主进程和渲染进程的宿主产物，发现打入 GitHub 代码即失败。[回放脚本](../../../../scripts/official-plugins/trialCheck.mjs)使用本地签名目录验证手动安装流程，包括取消和单独启用。它使用本地仓库、模拟的 `gh` 和本地模型服务。获批的创建命令在崩溃恢复和重启前后总共只写入一条测试记录。

`build:live` 回放开启 PR 状态后，用鼠标和键盘切换筛选，确认焦点保留，读取和选择次数不变。运行 `bash scripts/official-plugins/trial.sh --static` 可对照 1.0 包。

回放会检查超长 Git 日志是否影响进度上报。并行准备两个工作区时，在身份验证期间取消其中一个，另一个应继续运行，直到登录状态变化。脚本会在未打开插件页面的情况下等待一次正常刷新，并检查设置、两个启动台页面、徽标和摘要、引用代码、智能体回合、创建 PR、崩溃恢复、重启和禁用。脚本会打印 `.context/official-plugins/` 下的试跑目录，截图保存在其中的 `captures/`。省略 `--verify` 时可用输出的 `start` 命令手动启动。关闭试跑应用后，删除本次试跑目录即可清除应用副本和临时配置。

## 不变量

- `INV-PLUGIN-01` — `@cherrystudio/plugin-sdk` 仅暴露封闭的宿主自有子路径导出，保持 `src/shared`、`src/ui` 与 `src/server` 与禁止的运行时或宿主导入隔离，并使其直接依赖与 `pnpm-lock.yaml` 保持一致。（执行保障：`packages/plugin-sdk/tests/boundary/dependencies.test.ts`）
- `INV-PLUGIN-02` — 工作区插件包（`plugins/vcs`、`plugins/github`）强制执行独立的服务端与 UI TypeScript 边界：不允许使用宿主路径别名，服务端入口禁用 DOM 全局对象，UI 入口禁用 Node 全局对象。（执行保障：`plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`、`plugins/github/src/server/__tests__/moduleBoundaries.test.ts`）
- `INV-PLUGIN-03` — `PluginManagerService` 将官方插件安装授权绑定到单个发起者、访问摘要与提交哈希，拒绝过期或已撤销的预览，并拒绝覆盖磁盘上冲突的归档字节。（执行保障：`src/main/features/plugins/__tests__/PluginManagerService.test.ts`）
- `INV-PLUGIN-04` — 插件托管的 MCP 服务器从所属插件投影只读 `sourcePluginEnabled` 字段，在父插件禁用时禁用 UI 启用开关，并在出站 DTO 与服务写入前剥离该只读字段。（执行保障：`src/main/data/services/__tests__/McpServerService.test.ts`）
- `INV-PLUGIN-05` — 社区与官方插件打包渠道保持严格隔离：`--community` 拒绝保留的 `cherry.*`、`builtin.*` 与 `@cherrystudio/*` 命名空间，官方校验拒绝社区压缩包，且两者均不执行包内代码。（执行保障：`scripts/official-plugins/community.test.ts`）
- `INV-PLUGIN-06` — 社区目录锁定拒绝修改已锁定版本的字节，在下架时保留身份绑定而不触发紧急撤销，并将宿主侧社区预览限制为只读、不启用原生执行。（执行保障：`scripts/official-plugins/registry.test.ts`）
- `INV-PLUGIN-07` — 宿主托管的插件 UI 缓存（`useSharedCache`、`usePersistCache`）按 `(pluginId, key)` 隔离状态，通过宿主 `CacheService` 保持 `useSharedCache` 挂载只读，在主进程 `persist-cache.json` 上执行精确 UTF-8 字节上限，并将写入置于宿主 `(generation, cacheEpoch)` 屏障保护之下。（执行保障：`src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`、`src/main/services/plugins/__tests__/pluginPersistCache.test.ts`）
- `INV-PLUGIN-08` — 服务端 `ctx.cache` 在同一插件的所有单例命名空间之间共享单一带外宿主 `cacheEpoch`，维护 L1/L2 内存与持久化一致性，并在不向有界缓存表写入哨兵键的前提下拦截清理前或陈旧的在途提交。（执行保障：`packages/plugin-sdk/tests/unit/cache.test.ts`、`plugins/github/src/server/__tests__/githubAdapter.test.ts`）
- `INV-PLUGIN-09` — 带 Schema 的插件事件（`defineEvents`）在每个边界只执行一次校验并附带 O(N) 结构化可克隆性检查，并驱动由宿主 SWR 运行时承载的 `usePluginQuery` 重新验证，同时具备按插件分区的有界 LRU 淘汰与屏障触发中止。（执行保障：`packages/plugin-sdk/tests/unit/events.test.ts`、`src/renderer/components/plugins/__tests__/PluginQuery.test.tsx`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **在窗口入口内打包宿主 peer**：内置 UI 应将 `react`、`@cherrystudio/plugin-sdk` 和 `@cherrystudio/ui` 保留在必需的 `peerDependencies` 中。独立副本会割裂 `usePluginRpcClient` 作用域与宿主 Portal 上下文。
- **依赖未声明的宿主依赖或宿主路径别名**：插件直接导入的每个库都必须声明在自身 `package.json` 中，且禁止使用宿主路径别名、服务端 DOM 全局对象或 UI 端 Node 全局对象。
- **指望 `PluginManagerService` 为 UI 插件解析任意 npm 导入**：外部 UI 扩展通过 `plugin.json` 声明；独立分发的插件必须自行打包内部依赖并显式解析宿主共享模块。
- **绕过预览授权绑定或覆盖冲突归档**：官方插件安装必须校验发起者、摘要与提交锁定，并拒绝覆盖磁盘上不匹配的归档字节。
