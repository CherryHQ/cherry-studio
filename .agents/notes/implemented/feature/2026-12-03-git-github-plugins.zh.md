# Agent Note: Git 与 GitHub 内置插件

Status: implemented

[English](2026-12-03-git-github-plugins.md) | 中文

[宿主扩展决策](../architecture/2026-12-28-plugin-host-extensions.md)替换最初的内置 GitHub 注册方式。Git 仍为内置插件，继续负责仓库操作和工作树。

[Git 官方包提案](../../proposed/architecture/2026-12-28-git-official-package.md)将取代 Git 的内置分发方式。仓库操作、工作树安全规则与现有宿主插槽契约继续适用。

## Problem

Cherry Studio 的智能体工作区已支持通过 Pi Durable、Claude Code、Codex 与 ACP 运行时执行编码任务，但缺少集成的版本控制、Git worktree 工作流、按回合变更审阅与 GitHub Pull Request 操作能力。用户必须切到终端和浏览器去按回合/暂存/提交查看 diff、追踪已审文件、排查失败 CI 日志、解决冲突、评审或合并 PR，以及管理面向目标分支的特性 worktree。

如果把所有 Git 与 GitHub 逻辑直接塞进已有近 2000 行的 [AgentRightPane.tsx](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx)，会造成严重的厂商耦合。由于 Git 与 GitHub 首先作为**内部内置插件**落地，本 Spec 刻意不展开外部插件安装/卸载、对外稳定 ABI 承诺及插件间直接通信（归属或暂缓于 [模块边界与统一插件系统](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md)），而是聚焦在**业务逻辑、数据语义、Main/Renderer 插件边界、IPC 传输、Context/Hooks、设置页 Slot 与边界情况**。

本提案在 Cherry 托管 worktree 会话场景下部分替代 [会话 worktree 指示器](../../implemented/feature/2026-11-13-session-worktree-indicator.md) 的仅被动关联限制，同时完整保留其规范 Git 校验、detached HEAD 兼容、外部失效检测与会话移入回收站不误删 worktree 的安全约束。是否附加 GitHub Skill 或 MCP Server 保持解耦，不纳入 v1 范围。

宿主拥有[共享差异渲染](../architecture/2026-12-15-host-diff-surface.md)。插件可以通过 `agentDiffSourcePoint` 贡献数据，也可以在自定义面板内复用 `PluginDiffView`。Git 保留分支、暂存、提交和回合操作。

## Decision

[官方插件提案](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)调整 GitHub 分发方式，持久保存用于自动化的评审关联。Git 保持内置。下文的领域与工作树安全规则继续适用。

### 1. 插件包目录、进程边界与 IPC 传输

第一方内置插件放在 `plugins/*`（写入 `pnpm-workspace.yaml`，对齐 VS Code `extensions/*`），实行物理隔离，**严禁导入 `@main/*` 或 `@renderer/*`**。**不新建**混合 Command/Menu/QuickPanel 的大杂烩 `packages/ui-slots` 包，Command、Menu 与 QuickPanel 继续留在 `src/renderer/` 既有位置。

```text
packages/
  plugin-sdk/          # Host SDK entries: ., /api, /server, /server/agent, /ui, /ui/agent

plugins/
  vcs/                 # @cherrystudio/plugin-vcs (exports: ./contract, ./server, ./ui)
    src/contract/      # VCS types, provider token and Git worktree request builder
    src/server/rpcContract.ts  # IPC-free oRPC schemas, imported by UI for types only
    src/server/        # Main entry: defineServerPlugin — built-in Git adapter, worktree/snapshot hooks, oRPC router, prompt context
    src/ui/            # Renderer entry: defineUiPlugin — VCS diff source (agentDiffSourcePoint), Worktree/TargetBranch UI, VCS settings
  github/              # @cherrystudio/plugin-github (exports: ./server, ./ui)
    src/server/        # Main entry: defineServerPlugin — built-in GitHub adapter, dual auth, oRPC router, PR prompt context
    src/ui/            # Renderer entry: defineUiPlugin — GitHub PR panel, Agent handoff, Code Hosting settings
```

- **主进程宿主与领域插件分工（`src/main/` 零业务领域服务）**：
  - `PluginRegistryService`（宿主）：最小领域中立宿主，加载 `plugins/*` 的 `server` 入口（基于 `ProviderToken` 的 `registerProvider`/`getProviders`、强类型 `HookRegistry` 与 oRPC `PluginRpcRouterRegistry`）。宿主侧**不承载** `VcsService`、`CodeHostingService` 及 `vcs.*`/`code_hosting.*` 专属 IPC 路由表。
  - `plugins/vcs`（`server/`，内置 Git 适配器位于 `providers/git/`）：通过 `execFile` 参数数组执行 Git（优先系统 `PATH`，Windows 回退内置 MinGit；统一 `--` 路径分隔、`GIT_TERMINAL_PROMPT=0`、只读命令附加 `--no-optional-locks`、写操作按 `repoCommonDir` 串行排队），管理 worktree 与持久缓存回合快照，注册 `vcsProviderToken` 并通过自有 oRPC router 经 `agentDiffSourcePoint` 向宿主 `Changes` 面板提供 VCS diff 作用域与操作。后续新 VCS 插件（如 `plugins/jj`）导入 `@cherrystudio/plugin-vcs/contract` 即可注册新 `VcsProvider` 复用同一套贡献契约。
  - `plugins/github` 处理远端识别、身份验证、PR 查询与评审操作。
- **IPC 传输（不新增原生 Electron 通道，不改动 `src/preload/ipc.ts`）**：
  - **统一插件 RPC 漏斗（基于 `IpcApi` 的 oRPC）**：在 [IpcApiService.ts](../../../../src/main/ipc/IpcApiService.ts) 注册 `plugin.rpc.call`、`plugin.rpc.cancel` 与 `plugin.event` 承载 oRPC `IpcApiLink` / `RPCHandler`，各插件在 `shared/` 用 `@orpc/contract` 声明契约（配合 `@standard-schema/spec` 校验）、在 `server/` 注册实现、在 `ui/` 通过仅 `import type` 的 oRPC Proxy 客户端（`usePluginRpcClient` / `usePluginEvent`，零 Zod 运行时入 Renderer 包）调用，不自造 RPC 框架，也无需按业务域膨胀宿主 IPC 路由表。
  - GitHub 仅通过 `@cherrystudio/plugin-vcs/contract` 访问 Git 的公开能力。

### 2. 前端插件契约（`@cherrystudio/plugin-sdk/ui`）、设置页 Slot、Context 与 Hooks

由于物理隔离的 `plugins/*` UI 禁止导入 `@renderer/*`，仅靠裸 `SlotRegistry` 无法工作。各项能力按**运行进程**与**阶段**清晰拆分：

| 能力 | 运行进程与阶段 | 暴露形态 | Cherry 宿主桥接点 |
| --- | --- | --- | --- |
| `VcsProvider` | Main | `vcsProviderToken` · `ctx.registerProvider` · `ctx.getProviders` | `PluginRegistryService` |
| 回合观察者 | 主进程（插件激活） | 通过 `ctx.hooks.tap` 订阅 `agentTurnBeforeHook` 和 `agentTurnAfterHook` | [AgentSessionRuntimeService.ts](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) |
| Agent Prompt Context 注入（`agentContextProviderHook`） | Main（启动注册） | 收集型 Hook Token，经 `ctx.hooks.tap(agentContextProviderHook, fn)` 注入 | `AgentChatContextProvider`（注入分支/目标分支/worktree/冲突状态与可选 PR 摘要） |
| 强类型 UI Slot（`agentRightPanelSlot`、`agentDiffSourcePoint`、`agentSessionHeaderSlot`、`agentSessionSidebarBadgeSlot`、`agentWorkspaceProvisionerOptionsSlot`、`settingsPage`） | Renderer（启动注册） | 领域自持 `SlotToken`（`@cherrystudio/plugin-sdk/ui/agent`），经 `ctx.slots.register(token, contribution)` 注册（一律由宿主包 `ErrorBoundary`） | [RightPanel.tsx](../../../../src/renderer/components/chat/panes/Shell/RightPanel.tsx)、`DiffReviewPanel.tsx`、[SettingsPage.tsx](../../../../src/renderer/pages/settings/SettingsPage.tsx)、`AgentChat` |
| UI Context Keys（自动冠名 `plugin.<pluginId>.<key>`，如 `plugin.builtin.vcs.isRepo`、`plugin.builtin.github.hasPr`） | Renderer（组件渲染） | `usePluginContextKey(pluginId, key, value)` 栈式注册（自动按插件隔离并在卸载或停用时释放） | [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx) |
| 命令、QuickPanel 条目与插件 i18n | Renderer（启动注册） | `ctx.commands.register(...)`、`ctx.i18n.registerLoaders(...)` / `registerResources(...)` 写入隔离命名空间 `plugin:<pluginId>`（`plugins/*/src/locales/*.json` 接入 `i18n:sync` 与 `i18n:check` 自动校验） | `CommandProvider`、`QuickPanel`、`i18next` |
| 会话与界面绑定 | 渲染进程（组件渲染） | `usePluginApi` 提供领域命令，`useAgentSessionScope` 访问已挂载的工作台，`useAgent` 提交回合，`useWindow` 提供界面提示与外链跳转，`usePluginRpcClient`、`usePluginEvent`、`usePersistCache`、`usePluginTranslation` 提供插件服务 | `PluginUiHostProvider` 和 `AgentSessionPluginProvider` |

**双层设置页 Slot（`Settings > Plugins`）**：

- 复用 [SettingsPage.tsx](../../../../src/renderer/pages/settings/SettingsPage.tsx) 的二级子菜单模式（路由 `/settings/plugins/$pluginId`，接入 `settingsSearch` 搜索索引）。
- 同时支持声明式 `settingsSchema` 自动表单（简单配置项）与自定义 `settingsPage` 组件（页内可组合宿主渲染的 schema 区块）：
  - **VCS 设置（`plugins/vcs`）**：Git 可执行文件路径覆盖（系统 PATH / Windows MinGit / 自定义路径）、Worktree 默认目录与分支命名模板、Per-Turn 快照开关与阈值、插件启用/停用。
  - **代码托管设置（`plugins/github`）**：CLI（`gh`）检测状态、交互式 OAuth Device Flow 登录/登出、PAT 管理、GitHub Enterprise host 列表、PR 轮询间隔、默认合并策略（`merge` / `squash` / `rebase`）、插件启用/停用。

### 3. 数据模型（通用宿主插件持久化 + 可丢失状态走 `Cache`）

严格遵循 Cherry 的数据分层原则与通用插件持久化架构（[2026-12-03-plugin-persistence.md](../architecture/2026-12-03-plugin-persistence.md)），`plugins/vcs` 与 `plugins/github` **不新增任何按插件拆分的专用 SQLite 表或迁移**。第一方插件与第三方插件完全 dogfood 同一套 `ctx.storage`（`plugin_kv`、`plugin_entity_state`）与 `ctx.secrets`（`plugin_secret`）能力，且所有仓库级键均包含 **`repoKey`**（由规范 `repoCommonDir` / 项目根生成），确保未来单 Workspace 扩展到多 Project 时零迁移成本。

| 存储项 | 存储层与键 | 业务语义 |
| --- | --- | --- |
| Worktree 与目标分支状态 | **`agent_workspace_environment.provisioner_state_json`**（宿主行）与 **`ctx.storage.entity`**（`'session'` 上的 `plugin_entity_state`，`namespace: 'worktree'`，`key: repoKey`，及可选 `'workspace_environment'` 注解） | 托管 worktree 的供给与身份状态（`repoRoot`、`commonDir`、`branch`、`baseRef`、`branchCreatedByCherry`、`managedRoot`）保存在宿主行 `agent_workspace_environment.provisioner_state_json`（随环境创建原子写入、跨 `Clear Data` 保留并在写入 `released_at` 时清空）；可选环境注解通过 `PluginEntityWriteIntent`（`'created-environment'`）写入；用户选择的 `targetBranch` 覆盖值以及非 worktree Git 绑定保存在会话级 `ctx.storage.entity` 中，并在永久删除会话时自动级联清理。 |
| 代码托管账号元数据与令牌 | **`ctx.storage.kv`**（`plugin_kv`，键 `account:<providerId>:<host>`）+ **`ctx.secrets`**（`plugin_secret`，键 `token:<providerId>:<host>`） | 不可丢失的登录元数据（`{ authSource: 'gh-cli' | 'oauth-device' | 'pat', login, avatarUrl }`）存 `plugin_kv`，OAuth/PAT 令牌存仅主进程可见的 `plugin_secret`（对齐 Cherry 统一主进程 SQLite 凭据约定，不按表单独用 `safeStorage`）。`gh-cli` 模式按需调用 `gh auth token` 不落库；原始令牌绝不出主进程，也不进日志。 |
| `TurnVcsSnapshot` | 主进程 `ctx.persistCache`，按工作目录隔离，按会话筛选 | 保存助手消息 ID、回合前后树对象的 OID、状态、时间及变更统计。Git 可能回收未被引用的树对象。清除缓存时移除快照，保留工作树和会话绑定。 |
| `ChangeReviewState` | **渲染层/主进程持久 `Cache`**（`usePersistCache`，LRU 有界，不建 SQLite 表）；键 `(sessionId, repoKey, scopeKey, filePath)` | 可丢失的 UI 审阅进度：`{ reviewedFingerprint, reviewedAt }`。跨刷新/重启保留，零 SQLite 迁移开销；后续编辑导致指纹失配时自动重置未审。 |
| PR / CI / Timeline 投影 | **内存 `Cache`**（不建 SQLite 表）；键 `(repoRef, headBranch)` | 远端权威数据投影，主进程缓存，按需或在 PR 面板可见时刷新。 |

#### 内置插件生命周期（`Enable`、`Disable`、`Clear Cache`、`Sign Out`）

作为第一方内置领域插件，`plugins/vcs` 与 `plugins/github` 提供 **启用 / 停用**、**清除缓存** 以及显式领域操作（**登出账号**、**移除 Worktree**），**不提供卸载**（通用外部插件的卸载与清理顺序定义在 [模块边界与统一插件系统](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md)）：

- **停用 `plugins/vcs`**：立即释放其 `DisposableStore`（卸载其通过 `agentDiffSourcePoint` 提供的 diff 作用域、顶栏/文件操作与订阅，以及顶栏分支胶囊、侧栏 worktree 徽标、`worktree` provisioner、`plugin.builtin.vcs.*` Context Keys、`agent.turn.*` 快照钩子、`agent.context.provide` 与 `vcsProviderToken` 提供者，同时保持宿主自有的 `Changes` 面板及内置非 VCS 回合/工具 diff 完整可用），但**完整保留**用户的 Git 仓库、磁盘上的 worktree 目录与 `agent_workspace_environment` / `plugin_entity_state` 绑定记录，重新启用后无缝恢复。
- **停用 `plugins/github`**：立即释放 `PR` 右侧面板、停止后台 PR/CI 轮询、移除 `plugin.builtin.github.*` Context Keys、PR 上下文注入，但**保留** `plugin_kv` 账号元数据与 `plugin_secret` 凭据（仅在用户显式点击 **登出（Sign Out）** 时删除该 host 的凭据）。
- **清除缓存（Clear Cache）**：仅清空可丢失的 `TurnVcsSnapshot`、`ChangeReviewState` 与 PR/CI/Timeline 缓存，绝不触碰用户 worktree、`plugin_entity_state`、`plugin_kv` 或 `plugin_secret`。

### 4. 业务逻辑：Git Worktree 与 Target Branch

1. **新建会话与真工作区绑定**：
   - Git 仓库工作区中的会话默认运行在 **当前目录**；`plugins/vcs` 注册一个 `worktree` provisioner（[工作区环境](../architecture/2026-12-03-plugin-derived-workspaces.md)），宿主将其作为 **新建 Git Worktree** 提供，分支选项通过 `agentWorkspaceProvisionerOptionsSlot` 收集。
   - 选择 **新建 Git Worktree** 时，provisioner 按 `origin/HEAD` -> `main`/`master` -> 当前分支顺序推导默认 `targetBranch`，生成新分支建议名（冲突时明确提示或加后缀），并在 `ctx.paths.userAssets/<repoHash>/<slug>` 或用户指定的目录中创建 worktree。宿主把该目录注册为仓库工作区下的 `agent_workspace_environment` 记录，并在同一个 SQLite 事务内提交该记录、会话（`workspace_id` 指向仓库工作区且 `environment_id` 指向该环境）、不透明 provisioner 状态（`provisioner_state_json` 保存 `repoRoot`、`commonDir`、`branch`、`baseRef`、`branchCreatedByCherry`、`managedRoot`）以及任何可选的插件 `entityWrites`（`'created-environment'`）；提交失败或用户取消时调用 provisioner 的 `rollback`。
   - 所有智能体运行时（Pi Durable、Claude Code、Codex、ACP）、文件树、`Changes` 与 `PR` 面板统一作用于该 worktree 目录。
2. **Target Branch 管理**：
   - 比较差异时保留完整 Git 引用。提交给 GitHub 时，将 `refs/heads/release` 和 `refs/remotes/origin/release` 都解析为目标分支 `release`。只移除命名空间和远端引用的远端名，保留分支名称中的全部路径段。
   - 托管 worktree 的供给与身份状态（`repoRoot`、`commonDir`、`branch`、`baseRef`、`branchCreatedByCherry`、`managedRoot`）保存在 `agent_workspace_environment.provisioner_state_json`（跨 `Clear Data` 保留并留存创建期校验过的根目录用于后续释放），而用户选择的 `targetBranch` 覆盖值（同时涵盖 worktree 与非 worktree Git 会话）以及非 worktree Git 绑定则持久化到会话级 `ctx.storage.entity`（`entityType: 'session'`，`namespace: 'worktree'`），并即时驱动 `vs <targetBranch>` diff、提交列表范围、PR 匹配与 `Create PR` 的默认基准分支。
3. **健康检查、上下文注入与安全清理**：
   - 会话激活与回合前通过 `git rev-parse --git-common-dir` 与 `--show-toplevel` 复检仓库身份；显式支持 detached HEAD，不将其误判为分支错误。
   - 通过 `agent.context.provide` 在每回合注入精简的分支、`targetBranch`、worktree 路径与冲突状态；若 worktree 被外部删除或损坏，状态标为 `missing`/`invalid` 并注入不可用警告，禁止静默回退到主仓库目录继续写入。
   - 会话移入回收站时**绝不**删除 worktree。释放托管工作区环境（经由永久删除对话框，或经由宿主仅针对未引用且无风险环境的批量清理扫描）通过 provisioner 的 `release` 执行，且仅移除本地 worktree（绝不删除远端分支）：遵循标准 Git clean 语义（`dirtyCount === 0`，即 `git status --porcelain=v1 -z --untracked-files=all` 无任何已跟踪改动或未被忽略的未跟踪文件；被 `.gitignore` 忽略的文件在批量清理扫描中视为不阻塞，与非强制 `git worktree remove` 行为一致）且零未推送提交（`ahead === 0`，即已推送至上游/远端或已合并）的干净 worktree 在批量清理扫描中属于无风险，而任何脏工作区或未推送提交（`ahead > 0`）都会报告为风险、在批量清理中保留在磁盘上不释放，且必须经用户明确确认后才执行 `git worktree remove`（仅在明确强制确认时传 `--force`）。若用户需要保留被 `.gitignore` 忽略的文件（如本地草稿或 `.env.local`），应选择 **Keep Files** 或将其放在一次性 worktree 之外。

### 5. 业务逻辑：Per-Turn 快照与面向 `Changes` 面板的 VCS 贡献

1. **影子索引回合快照**：
   - 新回合与排队回合遵循同一基线规则。在工具修改工作树之前，给 `agent.turn.before` 有限时间捕获 `beforeTreeOid`。在 `agent.turn.after` 捕获 `afterTreeOid`。同一工作树中的回合重叠时，跳过无法归属的快照。快照可读后再通知相应会话的面板。 驱动已自行启动的回合带有 `timing: 'already-running'`，此时 VCS 将基线标为不可用。
   - 通过临时 `GIT_INDEX_FILE` 捕获工作树。若存在 `HEAD` 则用它初始化临时索引，执行 `git add -A` 和 `git write-tree` 后移除临时索引。用户的索引和提交保持不变。
   - VCS 在宿主等待的三秒内给基线采集分配更短的时限。超时、文件过多、采集失败或其他会话同时修改同一工作树时，将快照标记为 `incomplete`，保留原因供面板显示。回合继续执行。
2. **筛选维度**：
   - `Unstaged`：工作区相对暂存区（含未跟踪文件）。
   - `Staged`：暂存区相对 `HEAD`。
   - `All Working`：工作区加暂存区相对 `HEAD`（含未跟踪文件）。
   - `vs <targetBranch>`：基于 `git merge-base <targetBranch> HEAD` 到当前工作状态的三点 diff，只看本分支增量，不被目标分支新合入提交干扰。
   - `Commit`：列出 `merge-base(targetBranch, HEAD)..HEAD` 的提交列表，点选查看单次提交 diff。
   - `Per Turn` 按时间倒序列出缓存的 `TurnVcsSnapshot`，显示回合序号、状态和文件数。用户选中回合后比较两个树对象。观察者不会收到用户提示词及其摘要。用户切回某一范围时，应重新发起该范围内已中止的文件请求。
3. **浏览模式、Reviewed 快捷按钮与 Git 操作**：
   - **视图模式**：宿主 `Changes` 面板直接消费 `plugins/vcs` 提供的文件摘要（含 `+add/-del` 统计），提供单子目录自动压缩的文件树（如 `src/main/services`）与路径过滤。
   - **Reviewed 审阅流**：每个文件行与 diff 顶栏都提供一键 **Reviewed** 切换按钮，顶栏展示 `已审 X / Y` 进度、**隐藏已审** 开关，diff 视图提供 **标记已审并跳下一个** 快捷操作；后续回合或编辑改动文件时指纹变化，自动重置未审并提示“上次审阅后有变更”。
   - **Diff 渲染**：`plugins/vcs` 经由 `agentDiffSourcePoint` 向宿主提供 diff 作用域、文件摘要、patch、可选全文与 Git 操作；点击任何文件均在宿主自有的 `DiffReviewPanel.tsx` / `StyledDiffView.tsx` 适配层（详见 [Host Diff 渲染底座](../architecture/2026-12-15-host-diff-surface.md)）及共享 Pierre Worker 池中渲染，`plugins/vcs` 零直接导入 `@pierre/diffs`。
   - **Git 写操作**：单文件与批量 **Stage**、**Unstage**、**Discard**（二次确认，删除未跟踪文件给出显式提示），以及内联 **Commit**（提交信息、`Amend` 开关、空暂存区时支持一键“暂存全部并提交”）。

### 6. 业务逻辑：GitHub 鉴权与 `PR` 右侧边栏

1. **双轨 GitHub 鉴权（按 host 隔离，默认 `github.com`，支持 GHE）**：
   - 解析顺序：先读 `ctx.storage.kv` 与 `ctx.secrets` 已保存账号凭据（`oauth-device` / `pat` / 显式选中的 `gh-cli`），未配置时自动探测本机 `gh auth status --hostname <host>` 提供零配置一键启用。
   - **Device Flow（RFC 8628）**：通过 Electron `net.fetch` 调用 `/login/device/code` 并轮询 `/login/oauth/access_token`，在 PR 面板与 `Settings > Plugins > GitHub` 展示授权码、一键复制与浏览器打开入口。
   - **错误态**：令牌过期、HTTP 401 或权限不足（缺少 `repo` / `workflow` / `read:org`）时展示清晰的重登或切换鉴权横幅，绝不静默失败。
2. **PR 匹配、创建与可选上下文注入**：
   - 自动查找 PR 时校验主机、仓库、来源所有者、来源分支和已确认的目标分支。保留用户明确选择的 PR。概览、草稿、评审操作和导航均沿用主机、所有者、仓库与编号。仅凭分支名无法确定派生仓库中的 PR。
   - 命中 open PR 时，`plugins/github` 可通过 `agent.context.provide` 注入极简 PR 摘要（`PR #编号`、`baseBranch`、CI 汇总）。
   - 创建 PR 前确认已保存的会话目标分支。目标变化后刷新会话头部和 PR 面板。用户手动填写的目标分支优先于默认值。保存失败时显示错误并保留上次确认的值。
3. **PR 操作与子视图**：
   - **顶栏与同步操作栏**：PR `#编号`、标题、状态/草稿徽标、`head -> targetBranch`、浏览器打开、刷新，以及 **Commit**、**Push**（无 upstream 自动 `-u`；绝不静默强推；分叉时仅经显式确认才走 `--force-with-lease`）、**Pull**、**Resolve Conflict**、**Review**（`Approve` / `Request Changes` / `Comment`，优雅处理不能自批自己 PR 的限制）和 **Merge**（遵循仓库允许的 `merge` / `squash` / `rebase`、可选删远端分支；遇 `DRAFT`、`CONFLICTING` 或必选检查/评审阻塞时禁用并展示具体原因）。
   - **Checks（CI）页签**：汇总 Check Runs 与 Commit Statuses（`queued` / `in_progress` / `passed` / `failed` / `skipped`），展示耗时与可展开截断日志（附外链看全量），失败项提供 **Autofix** 按钮。
   - **Review 页签**：按文件分组展示评审线程与 diff 上下文，支持行内回复、`Resolve` / `Unresolve`，以及单条或批量 **交给智能体处理（Address with Agent）**。
   - **Timeline 页签**：按时间顺序展示提交、评论、评审决策、force-push 与状态变更，支持发表评论。
4. **智能体联动（`Autofix`、`Resolve Conflict`、`Address with Agent`）**：
   - 三项操作均构造有界结构化提示（失败检查名与截断尾部日志、冲突文件列表与相对 `targetBranch` 的合并/变基指引、或评审线程文件/行号/内容），通过 `useAgent()?.turns.submit(...)`（经弹窗确认并桥接至 Cherry 标准回合准入）提交到当前智能体会话，绝不绕过工具审批也不静默修改文件。
   - 非 Git 工作区或非 GitHub 远端平滑降级（展示清晰空态/不支持态，零后台轮询）。

### 7. Git 与 GitHub 如何协作

`plugins/vcs` 持有 [VCS 公开契约](../../../../plugins/vcs/src/contract/index.ts)。仓库发现、状态与差异可跨实现讨论。索引、引用、工作树和树快照具有 Git 语义。保留当前单个 `VcsProvider`，遇到第二种实现时再根据实际差异拆分能力。平台只负责注册和发现。

| 步骤 | 谁负责 | 失败时的行为 |
|---|---|---|
| 选择实现 | GitHub 通过 `vcsProviderToken` 查询并匹配 `gitProviderId` | 找不到 Git 时禁用依赖 Git 的操作，不按注册顺序选择其他实现 |
| 描述评审对象 | GitHub 核对主机、所有者、仓库和 PR 编号，为选中的工作区解析远端和 `refs/pull/<number>/head` | 无匹配或查询失败时暂停隔离创建，允许选择其他目录或克隆仓库 |
| 准备工作树 | Git 通过 `gitReviewWorktree` 封装供应器身份、选项、分支命名与回退策略 | 抓取结果绑定到本次操作，其他请求覆盖 `FETCH_HEAD` 时仍须检出原提交或停止创建 |
| 创建会话 | [宿主客户端](../architecture/2026-12-17-agent-plugin-client.md)协调环境、进度与会话提交 | 取消或提交失败时由供应器回滚 |

抽屉按账号、主机、仓库和 PR 编号隔离状态。切换标签后，旧请求只能更新原 PR 的关联。恢复会话时，只有 `sessions.get` 明确返回 `null` 才能移除关联。暂时的读取错误应允许重试。普通会话可以使用用户主动选择的工作区，隔离评审还要验证远端。 VCS 通过 `getStatus().fetchSource` 提供创建时使用的远端和引用。GitHub 解析评审编号。若记录的远端已消失，停止关联。缺少来源记录时，只有能通过本地提交唯一核对的候选才可按分支名恢复关联。

GitHub 自行维护登录、收件箱、评审线程、CI、提示词和页面布局。只有其他插件确实需要共享仓库关联、变更请求身份或评审数据时，才把相应能力抽成公开契约。无需提前把整个适配器变成 `CodeHostingProvider`。

### 8. 模块隔离：编译期、Oxlint 与边界单测

为保证 `packages/plugin-sdk`、`plugins/vcs`、`plugins/github` 与 Cherry 宿主代码长期保持清晰隔离：

- **编译期与类型系统边界**：
  - SDK 与 VCS 各自通过独立的 TypeScript 项目验证服务端与 UI 环境。GitHub 的服务端和 UI 目前分别由根目录的 `tsconfig.node.json` 和 `tsconfig.web.json` 检查。插件通过 `package.json` 的 `exports` 公开入口。跨插件只能引用公开契约，UI 到同插件服务端 RPC 模块的依赖限于类型。
  - 使用判别联合（`VcsHead` 区分 `branch` 与 `detached`、`TurnVcsSnapshot` 区分 `complete` 与 `incomplete`、`CodeHostingAuthStatus` 采用厂商中立的 `'cli'` 来源且 UI DTO 物理不含 `token`）、克制的领域类型区分（保持宿主 `string` ID 不强行加 Brand，待统一现有 `MiniAppId`/`RuntimeId`，仅对易混淆值如 `TreeOid` 与 `CommitSha` 做区分）、对齐 [IpcError](../../../../src/shared/ipc/errors/IpcError.ts) 的开放 `PluginErrorCode`、最小宿主校验 `CallContext`、统一按领域分治的强类型 Token（`define*Hook`、`defineSlot`、`defineProvider` 加 `ctx.getProviders(token)`）、分离的 `ServerPluginContext` / 启动注册期 `UiPluginContext` / 渲染期 React Hooks、`@orpc/contract` 路由加 `@standard-schema/spec` 校验（零 Zod 进 Renderer），以及宿主托管的 `DisposableStore` 清理。
- **[oxlint.config.mts](../../../../oxlint.config.mts) `overrides` 强制规则（`oxlint --deny-warnings`）**：
  - `plugins/**/*.{ts,tsx}`：禁止宿主路径别名、`electron`、`better-sqlite3`、`drizzle-orm/**`、相对路径导入 `src/{main,renderer,shared,preload}/**`、`window.api` 与 `window.electron`。
  - `plugins/*/**/*.{ts,tsx}`：禁止跨插件实现导入（`@cherrystudio/plugin-*` 根路径与 `./server`/`./ui`/`./shared`，以及相对路径越界 `plugins/`），**仅允许**导入纯契约子路径 `@cherrystudio/plugin-*/contract`。
  - `plugins/*/src/{contract,shared,server,ui}/**` 与 `packages/plugin-sdk/src/**`：强制跨端隔离，在 `plugins/*/src/server/**` 中禁止 `child_process` 的 `exec`/`execSync`（强制 `execFile` 参数数组），并将 `plugins/*/src/ui/**` 纳入 Cherry 渲染层 UI lint 规则。
  - `src/main/**` 与 `src/renderer/**`（仅白名单豁免 `src/main/services/plugins/registerBuiltinPlugins.ts` 与 `src/renderer/services/plugins/registerBuiltinUiPlugins.ts`）：禁止导入 `@cherrystudio/plugin-*`、`(?:^|\.\./)plugins/` 及 `@cherrystudio/plugin-sdk/{src,dist}/**`，确保 `AgentRightPane.tsx`、`SettingsPage.tsx` 与宿主服务永远无法直接导入具体插件。
- **边界与防泄漏单测**：为 `packages/plugin-sdk`、`plugins/vcs`、`plugins/github` 增加 `tests/boundary/dependencies.test.ts`（对齐 [Pi Durable 边界测试](../../../../packages/agent-runtime-pi-durable/tests/boundary/dependencies.test.ts)），校验封闭 `exports`、运行期 `dependencies` 白名单、lockfile 一致性、`./contract` 零运行期依赖以及 Second-Plugin Test（`packages/plugin-sdk` 与宿主核心管道中零具体插件或业务领域术语泄漏）。

### 9. 垂直交付拆分（叠层 PR）

| 层级 | 范围 | 验证边界 |
| --- | --- | --- |
| PR 0（Spec） | 三份双语 Spec（`2026-12-02-plugin-module-boundaries`、`2026-12-03-plugin-persistence` 与 `2026-12-03-git-github-plugins`） | `pnpm docs:check` 与语义评审 |
| PR 1 | 零运行时 `packages/protocol`、纯宿主 `packages/plugin-sdk`（`.`、`./server`、`./ui`、`./ui/agent`；开放 `PluginErrorCode`、`define*Hook`、`defineSlot`、`defineProvider` 加 `ctx.getProviders`、`defineServerPlugin`、`defineUiPlugin`、`DisposableStore`）、基于 `plugin.rpc.*`/`plugin.event` 的 oRPC `IpcApiLink` / `RPCHandler`、`RightPanel` slot 桥接、`Settings > Plugins` 路由/slot、自动冠名的 `CommandContextKeyProvider` 与 `plugin:<id>` i18n 桥接、`PluginRegistryService`、`"plugins/*"` workspace 接入、`oxlint.config.mts` 隔离规则（仅放行 `./contract`）与边界防泄漏单测 | 包单元与边界测试 + `oxlint --deny-warnings` + `AgentRightPane` 与 `SettingsPage` 回归测试 |
| PR 2 | 通用宿主插件持久化（[2026-12-03-plugin-persistence.md](../architecture/2026-12-03-plugin-persistence.md)）：`@cherrystudio/protocol/domain/entity`（`EntityType`）、`@cherrystudio/plugin-sdk/server` 中的 `PluginStorageHandle`/`PluginSecretsHandle`/`PluginEntityWriteIntent`、3 张通用 SQLite 表（`plugin_kv`、`plugin_entity_state`、`plugin_secret`）、`PluginStorageService`（原子 `batch` + 乐观 `revision` CAS + `remapEntityTx` + `applyEntityWriteIntentsTx`）、`plugin.clear_data` IPC 以及全量实体永久删除同事务级联清理 | `pnpm db:migrations:check`、`setupTestDatabase()` 存储/级联测试以及 `PluginRegistryService` 隔离与防僵尸测试 |
| PR 3 | `plugins/vcs`（`./contract` `VcsProvider` 与 `vcsProviderToken`、`./server` 内置 Git 适配器 + worktree/回合快照 hooks + `agent.context.provide` + oRPC router）、基于 `ctx.storage.entity` + `PluginEntityWriteIntent` 的 worktree 绑定、主进程持久缓存回合快照、`plugins/vcs` Worktree + Target Branch UI 与 VCS 设置页 | 真实 `git init` 夹具测试、`setupTestDatabase()` 持久化测试与 Electron worktree 测试 |
| PR 4 | `plugins/vcs` `ui/` 通过 `agentDiffSourcePoint` 向宿主 `Changes` 面板贡献作用域与操作（unstaged / staged / working / vs target / commit / per-turn 筛选、持久 `Cache` 指纹失效 Reviewed 快捷按钮、stage/unstage/discard/commit 操作，零直接导入 `@pierre/diffs`） | 渲染层契约测试 + Electron 实机 diff/已审走查 |
| PR 5 | `plugins/github`（`./server` 内置 GitHub 适配器 + PR 上下文注入 + 查询 `vcsProviderToken` 的 oRPC router）、双轨鉴权（`gh` CLI + RFC 8628 Device Flow + PAT 存于 `ctx.storage.kv` 与 `ctx.secrets`）、GitHub REST/GraphQL 客户端与代码托管设置页 | 模拟 HTTP、数据库与令牌脱敏测试 + 真实 `gh`/OAuth 验证 |
| PR 6 | `plugins/github` `ui/` `PR` 右侧边栏（CI 状态/日志 + Autofix、PR Review/Approve/回复/Resolve、Merge、经 `vcsProviderToken` 执行 Commit/Push/Pull、Resolve Conflict、Timeline、Create PR） | 渲染层契约测试 + Electron 实机 PR 全流程走查 |

## Alternatives considered

- **把 `VcsProvider` 与 `CodeHostingProvider` 留在 `packages/plugin-sdk` 并在宿主建 `VcsService` / `CodeHostingService`**：不采用，宿主本身不直接调用 VCS 或代码托管，把业务领域 SPI 放进平台 SDK 会让未来每个插件领域都污染 `packages/plugin-sdk`。迁入领域插件的 `./contract` 后，`packages/plugin-sdk` 保持纯宿主所有权。
- **预先拆分通用接口和厂商适配器**会增加空壳包和开关依赖。等第二个实现验证共享语义后再拆分。

- **把 Git 与 GitHub 直接写进 `src/renderer/features/` 或 `AgentRightPane.tsx`**：不采用，因为 `AgentRightPane.tsx` 已近 2000 行，且代码留在 `src/renderer/` 内会直接依赖渲染层内部模块，无法真正检验插件隔离边界。
- **新造混合 Command、Menu、QuickPanel 与 Slots 的 `packages/ui-slots` 包**：不采用，属于大杂烩包；Command、Menu 与 QuickPanel 在 `src/renderer/` 已有清晰归属，客户端插件四件套契约直接收敛在 `@cherrystudio/plugin-sdk/ui` 更易维护。
- **沿用 [2026-11-13-session-worktree-indicator.md](../../implemented/feature/2026-11-13-session-worktree-indicator.md) 仅做被动 worktree 指示器而不切换会话 `workspaceId`**：在 Cherry 托管 worktree 场景下不采用，因为原生运行时 cwd 与文件树留在主仓库会造成编辑目录割裂。
- **仅依据智能体文件编辑工具调用汇总 per-turn 变更**：不采用，因为 shell 命令和外部 CLI 运行时会绕过内置文件工具；临时 `GIT_INDEX_FILE` 加 `git write-tree` 能在所有运行时下无侵入获取真实 diff。
- **把 `TurnVcsSnapshot` 与 `ChangeReviewState` 建成 SQLite 表**：不采用，属过度设计。无引用松散 Git tree 对象本身受 `git gc` 生命周期限制，而文件已审勾选属可丢失的 UI 审阅进度，两者放进 Cherry 持久 `Cache` 即可支持重启保留且零建表与迁移开销。
- **把 GitHub OAuth 接入 `OAuthRuntimeService` 或单独用 `safeStorage` 存令牌**：不采用，因为 [OAuthRuntimeService](../../../../src/main/services/oauth/runtime/README.md) 绑定在 AI `user_provider` 的 PKCE 回环流上，且 Cherry 当前凭据统一存于主进程 SQLite `authConfig`（后续统一由独立加密层覆盖）。
- **在 v1 加入插件间直接通信、GitHub Skill / MCP 捆绑或外部插件安装/卸载器**：暂缓，确保 v1 聚焦在端到端内部 Git/GitHub 业务交付，不引入过早复杂度。

## Consequences

- **大仓与未忽略产物下的回合快照开销**：在含大量未忽略构建目录的大仓中执行临时索引 `git add -A` 可能偏慢或产生松散对象。通过严格 `timeoutMs` 与未跟踪文件数上限（`baseline-skipped` 降级）、将快照放在流式输出热路径之外并依赖标准 Git GC 缓解。
- **GitHub OAuth Device Flow Client ID**：RFC 8628 Device Flow 需要注册 GitHub OAuth App Client ID（无需 client secret）。在构建配置写入官方 Client ID 前，`gh` CLI 自动复用与 PAT 可开箱即用，Device Flow 同时支持可配置 Client ID。
- **GitHub API 频率限制与超大 CI 日志**：多标签页轮询 PR 与时间线可能消耗配额，单次任务日志可达数十 MB。仅在 PR 面板可见激活时轮询，配合 ETag 条件请求与手动刷新，并对下发至渲染层和 Autofix 提示的日志执行尾部截断。
- **Worktree 生命周期与磁盘占用**：长期创建托管 worktree 可能占用磁盘或被外部删除。会话激活时复检 worktree 健康状态，提供带未提交/未推送安全检查的显式清理，仅对未引用且干净的 worktree（按标准 `git status --porcelain=v1 -z --untracked-files=all` 语义满足 `dirtyCount === 0`，将被 `.gitignore` 忽略的文件视为不阻塞除非用户选择 **Keep Files**，且 `ahead === 0`，仅删除本地 worktree 而绝不删除远端分支）允许批量清理扫描，绝不自动删除脏工作或未推送工作。
- **并发 Git 索引锁冲突**：并发用户/智能体 `git` 命令与后台刷新可能竞争 `.git/index.lock`。快照使用独立临时 `GIT_INDEX_FILE`，只读查询附 `--no-optional-locks`，`VcsService` 对写操作按 `repoCommonDir` 串行排队。

## Verification

- AC1 — `packages/plugin-sdk/package.json`、`packages/plugin-sdk/tests/boundary/dependencies.test.ts`、`packages/plugin-sdk/tests/unit/sdk.test.ts`、`plugins/vcs/src/contract/index.ts`、`plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`、`plugins/github/src/server/__tests__/moduleBoundaries.test.ts`、`oxlint.config.mts` 与 `src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx` 验证了宿主侧 SDK 边界、仅限 `./contract` 的跨插件导入与 oRPC 传输。
- AC2 — `plugins/vcs/src/server/worktreeProvisioner.ts`、`plugins/vcs/src/server/__tests__/worktreeProvisioner.test.ts` 与 `plugins/vcs/src/server/__tests__/targetBranchRef.test.ts` 覆盖了规范仓库校验、托管 worktree 环境绑定、会话目标分支持久化、detached HEAD 处理及移入回收站不删 worktree。
- AC3 — `plugins/vcs/src/server/turnSnapshots.ts`、`plugins/vcs/src/server/snapshot.ts` 与 `plugins/vcs/src/server/__tests__/turnSnapshots.test.ts` 验证了基于临时索引存入 `ctx.persistCache` 的每回合树快照、`incomplete` 基线标记以及清缓存不触碰 worktree。
- AC4 — `plugins/vcs/src/ui/vcsDiffSource.ts`、`plugins/vcs/src/ui/__tests__/vcsDiffSource.test.ts`、`plugins/vcs/src/ui/GitChangesSection.tsx`、`plugins/vcs/src/ui/__tests__/GitChangesSection.test.tsx`、`src/renderer/components/diff/DiffReviewPanel.tsx` 与 `src/renderer/components/diff/__tests__/DiffReviewPanel.test.tsx` 覆盖了经由 `agentDiffSourcePoint` 接入宿主 Changes 面板的 VCS diff 作用域。
- AC5 — `src/renderer/components/diff/DiffReviewPanel.tsx` 与 `src/renderer/components/diff/__tests__/DiffReviewPanel.test.tsx` 验证了按指纹持久化已审状态、计数、隐藏已审、标记已审并跳下一个及再次修改后的自动失效。
- AC6 — `plugins/vcs/src/server/git.ts`、`plugins/vcs/src/server/vcsProvider.ts`、`plugins/vcs/src/server/__tests__/git.test.ts`、`plugins/vcs/src/server/__tests__/vcsProvider.test.ts`、`plugins/vcs/src/server/__tests__/refs.test.ts`、`plugins/vcs/src/ui/VcsDiffHeaderActions.tsx` 与 `plugins/vcs/src/ui/__tests__/VcsDiffHeaderActions.test.tsx` 覆盖了参数数组 Git 操作、目标分支切换与冲突提示。
- AC7 — `plugins/github/src/server/githubAdapter.ts`、`plugins/github/src/server/cli.ts`、`plugins/github/src/server/__tests__/githubAdapter.test.ts`、`plugins/github/src/server/__tests__/cli.test.ts` 与 `plugins/github/src/server/__tests__/cli.stdin.test.ts` 覆盖了 `gh` CLI 探测、Device Flow 与 PAT 存入 `ctx.storage.kv` / `ctx.secrets` 以及令牌隔离。
- AC8 — `plugins/github/src/ui/GitHubPrRightPanel.tsx`、`plugins/github/src/ui/__tests__/GitHubPrRightPanel.test.tsx`、`plugins/github/src/ui/GitHubPrChecksPopover.tsx`、`plugins/github/src/ui/GitHubPrConversation.tsx`、`plugins/github/src/ui/GitHubPrActionsMenu.tsx` 与 `plugins/github/src/server/__tests__/prIdentityAndTarget.test.ts` 覆盖了 PR 发现/创建、CI 检查、评审线程、时间线、合并控制及 Git 同步操作。
- AC9 — `plugins/github/src/ui/GitHubPrAgentDrawer.tsx`、`plugins/github/src/ui/__tests__/GitHubPrAgentDrawer.test.tsx`、`plugins/github/src/ui/gitActionsLogic.ts`、`plugins/github/src/ui/__tests__/gitActionsLogic.test.ts`、`plugins/github/src/ui/prReviewLogic.ts` 与 `plugins/github/src/ui/__tests__/prReviewLogic.test.ts` 验证了 Autofix、Resolve Conflict 与 Address with Agent 经由标准回合提交交接给智能体。
- AC10 — `plugins/github/src/server/__tests__/githubWorkspaceMatching.test.ts`、`plugins/vcs/src/ui/__tests__/GitBranchStatusPill.test.tsx` 与 `plugins/github/src/ui/__tests__/GitHubHeaderControl.test.tsx` 验证了非 Git 工作区与非 GitHub 远端的平滑降级，且未捆绑 GitHub Skill 或 MCP 服务。
- AC11 — `plugins/vcs/src/ui/VcsSettingsCard.tsx`、`plugins/github/src/ui/GitHubSettingsCard.tsx`、`plugins/github/src/ui/__tests__/GitHubSettingsCard.test.tsx`、`plugins/vcs/src/server/agentContext.ts`、`plugins/github/src/server/agentContext.ts` 与 `src/renderer/components/plugins/__tests__/PluginHostIntegration.test.tsx` 覆盖了插件设置页、提示词上下文注入与隔离的 UI Context Keys。
