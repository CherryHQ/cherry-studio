# Agent Note: 插件供给的 Agent 工作区环境

Status: implemented

[English](2026-12-03-plugin-derived-workspaces.md) | 中文

## Problem

[Git 与 GitHub 插件](../feature/2026-12-03-git-github-plugins.md)需要让 Session 运行在隔离的 Git worktree 中。如果在 `session.create.before` 中创建 worktree，并把它注册为普通的 `type: 'user'` `agent_workspace`，仅靠插件实体状态保存绑定关系，会带来三个结构性问题：

- worktree 会作为一个无关项目出现在工作区选择器和侧边栏分组中，而不是归在它来源的工作区下；
- 没有任何一方负责它的生命周期结束：将 Session 移入回收站或永久删除、清空回收站、删除 Agent，目录都会留在磁盘上，直到用户找到插件专属的 **Remove Worktree** 操作；
- 其他隔离机制（另一种 VCS 如 `jj`、写时复制克隆、容器卷）都得在各自插件里重建同一套创建、取消、回滚、风险检查和清理流程。

如果直接在 `agent_workspace` 表上叠加第三种 `type = 'derived'` 并塞入可空的 `parent_id` / `origin` / `released_at` 列，又会把一次性执行环境混进逻辑项目/工作区表里，迫使所有工作区 `type` 分支、选择器和侧边栏分组都去过滤派生记录，还会与未来多目录工作区演进冲突。

[插件持久化](2026-12-03-plugin-persistence.md)底座已经能在宿主实体创建的同一事务中提交插件状态（`PluginEntityWriteIntent`），因此宿主需要为插件供给的执行环境建立独立的、与 VCS 无关的宿主实体，同时让 `agent_workspace` 严格保持为逻辑上的用户与系统工作区。

## Decision

### 1. 宿主拥有的 `agent_workspace_environment` 记录与 `agent_session.environment_id`

- `agent_workspace` 保持完全不变（`type` 严格保留为 `'user' | 'system'`，不增加 `derived` 类型或父级/释放列）。
- 新增独立的宿主表 `agent_workspace_environment`：
  - `id`（UUID 主键）
  - `workspace_id`（`FK -> agent_workspace.id ON DELETE SET NULL`，带索引；删除父级 `agent_workspace` 时会级联删除其 Session 并将 `workspace_id` 置为 `NULL`，随后触发 `releaseUnreferenced` 仅释放无风险环境，有风险目录保留在磁盘上）
  - `name`（`text NOT NULL`）
  - `path`（`text NOT NULL UNIQUE`）
  - `plugin_id`（`text NOT NULL`）与 `provisioner_id`（`text NOT NULL`），显式标识归属的插件与 provisioner
  - `provisioner_state_json`（可空 `text`；宿主持有的不透明生命周期/释放状态，受 `stateSchema` 校验，在释放前跨 `plugin.clear_data` 持久化保留）
  - `released_at`（可空时间戳；`NULL` 表示活跃/可复用，非空表示已释放历史）
  - `created_at`、`updated_at`
- 在 `agent_session` 新增一个可空外键 `environment_id`（`FK -> agent_workspace_environment.id ON DELETE SET NULL`，带索引）。
  - `agent_session.workspace_id` **始终**指向顶层 `agent_workspace`。侧边栏分组、工作区选择器和项目切换天然成立，无需任何 `derived` 过滤逻辑。
  - 共享辅助函数 `getSessionWorkingDirectory(session)` 返回 `session.environment?.path ?? session.workspace.path`。所有 Agent 运行时、MCP 工作区解析、提示词上下文、文件树与内联状态 UI 都通过该函数读取执行目录。
  - 将空 Session 切换到另一个 `workspace_id` 时自动清空 `environment_id = NULL`。
  - 已释放的环境拒绝绑定新 Session，仅作为历史保留。
- 在 `EntityType` 中新增 `'workspace_environment'`，在 `PluginEntityWriteIntent['target']` 中新增 `'created-environment'`，使插件可选附加注解写入 `plugin_entity_state`（并在删除环境或 `plugin.clear_data` 时清理），而 provisioner 自己的不透明生命周期与释放状态保存在宿主行 `agent_workspace_environment.provisioner_state_json` 中（跨 `plugin.clear_data` 保留，仅在写入 `released_at` 时清空）。
- 宿主从不解释目录内容。它只记录 `(plugin_id, provisioner_id)`，并在每次目录操作时询问该插件。
- **未来多目录演进**：当工作区支持多目录时，只需在 `agent_workspace_environment` 增加 `source_root_path` 并将 Session 关联从单列 `environment_id` 演进为 `agent_session_environment` 关联表，无需改动 `agent_workspace`。

### 2. Provisioner 契约（`@cherrystudio/plugin-sdk/server/agent`）

插件通过 `agentWorkspaceProvisionerToken`（`ctx.registerProvider`）提供实现：

```ts
interface AgentWorkspaceProvisioner<TOptions, TState> {
  readonly id: string
  readonly labelKey: string
  readonly optionsSchema: StandardSchemaV1<unknown, TOptions>
  readonly stateSchema: StandardSchemaV1<unknown, TState>
  isApplicable(input: { parentPath }, ctx): Promise<boolean>
  provision(input: { parentPath, options, onProgress }, ctx): Promise<{
    path: string
    name: string
    state: TState
    entityWrites?: readonly PluginEntityWriteIntent[]
  }>
  rollback(input: { path, state }, ctx): Promise<void>
  inspectRelease(input: { path, state }, ctx): Promise<{ risks, options }>
  release(input: { path, state, force, options }, ctx): Promise<void>
}
```

- `provision` 在写事务之前、事务之外运行，响应 `ctx.signal`，并通过 `onProgress`（`agent.workspace.environment.progress`）报告进度。
- 宿主在 provision 前用 `optionsSchema` 校验 `options`，每次读取时用 `stateSchema` 校验已存储的 `state`，因此两者的结构都由插件掌控。
- Renderer 插槽 `agentWorkspaceProvisionerOptionsSlot`（`src/renderer/utils/agentPluginSlots.ts`）让插件在空 Session 输入框下方的工作区模式选择器旁渲染受控的内联选项控件（`{ parentPath, value, onChange, disabled }`，例如选择基准引用）；没有贡献时宿主以 `{}` 直接 provision。
- Renderer 插槽 `agentWorkspaceInlineStatusSlot`（`src/renderer/utils/agentPluginSlots.ts`）让插件在空 Session 处于当前工作副本或已有环境时，在同一控制条中渲染紧凑的内联工作区状态（`{ workspacePath, isIsolated }`，例如当前 VCS 分支）。

### 3. 创建、取消与原子提交

`WorkspaceEnvironmentService`（Main，`agent.workspace.environment.*` IpcApi 路由）负责环境的供给与 Session 绑定：

1. `agent.workspace.environment.list_by_workspace` 列出某个用户工作区下尚未释放的环境，使空 Session 可以通过 `agent.workspace.environment.set_session_environment` 绑定并复用已有环境（或通过 `environmentId: null` 切回当前工作副本），不改变 `agent_session.workspace_id`，也不删除环境。
2. 通过 `agent.workspace.environment.create_session` 创建新环境（接受可选 `sessionId`，从而允许 UI 将 provision 推迟到用户发送第一条消息时执行，避免组件重挂载或留下孤儿占位会话）：解析 provisioner、校验选项并调用 `provision`。相同 `operationId` 的并发调用共享一次运行；`agent.workspace.environment.cancel` 会中止它。
3. 在同一个 `withWriteTx` 中插入带序列化 `provisioner_state_json` 的 `agent_workspace_environment` 记录，为既有的空 `sessionId` 绑定 `environment_id`（断言 0 条消息且 `workspace_id` 一致）或插入 `workspace_id = parentWorkspaceId`、`environment_id = env.id` 的新 Session，并在 `entityWrites` 非空时调用 `applyEntityWriteIntentsTx`，以 `{ 'created-session', 'created-workspace', 'created-environment' }` 写入插件可选实体状态并打上 provisioner 经过校验的 `pluginId`。
4. 如果运行被取消或事务抛错，调用 `rollback`，确保创建失败不会留下孤儿目录。

这样无需 `session.create.before` hook 就满足了持久化 Spec 的同事务规则：provisioner 是唯一创建外部资源的一方，而补偿由宿主负责。跨窗口工作区能力缓存（`WorkspaceEnvironmentCatalogService`）、`agent.session.forkTargets` 菜单投影与事务化会话 Fork 目标供给（`AgentSessionForkOperations`）的详细设计见[统一渲染层 Contribution 内核](../../implemented/architecture/2026-12-16-renderer-contribution-architecture.md)。

### 4. 释放

- `getReleaseState(environmentId, excludeSessionId?)` 执行无 VCS 检查的快速资格判断（仅查 SQLite 与插件注册表），返回是否仍有未永久删除的 Session 绑定该环境（`inUse`）以及提供该环境的插件是否处于激活状态（`available`）。
- `inspectRelease(environmentId, excludeSessionId?)` 在此基础上调用 provisioner 报告 `risks`（未提交的改动、未推送的提交、已初始化子模块、锁定或不可访问目录）与释放 `options`。
- `release(environmentId, { keepFiles, force, options })` 要求已没有任何未永久删除的 Session 绑定（所有引用的 Session 都必须已永久删除）。`keepFiles` 只设置 `released_at`，把目录留给用户，插件未激活时也可使用。否则由插件的 `release` 删除目录；没有 `force` 时，只要存在风险宿主就拒绝。`provisioner_state_json` 会在设置 `released_at` 的同一事务中清空。
- 把 Session 移入回收站从不释放其环境。对绑定了未释放环境的 Session 执行永久删除时（且无其他未永久删除的 Session 绑定该环境），确认对话框通过 `getReleaseState` 快速判定，不再因 VCS 检测阻塞确认：默认勾选**移除**（删除后通过 `release_async` 后台异步清理），取消勾选则记录 `keepFiles`。
- 异步清理（永久删除 Session 后的 `release_async`）与批量清理（`purgeSessions`、保留期清理、连同 Session 永久删除 Agent 以及删除父级 `agent_workspace`）统一收敛到 `releaseUnreferenced`：每个未引用环境在有界 15 秒取消预算（`ctx.signal`）内执行单次 `inspectRelease` + `release`。释放预留与路径预留会一直保持到 provisioner 结束，避免旧版忽略取消信号的插件在破坏性 `release()` 期间与并发释放产生竞态。无风险且未被普通工作区认领的环境会自动释放；当清理因存在风险、超时或异常而失败时，目录保持未释放状态留在磁盘上，Main 会向触发窗口（或主窗口）发送 `agent.workspace.environment.cleanup_failed`，由用户查看原因并选择 **Delete anyway（仍然删除）**。点击 **Delete anyway** 会携带 `confirmedRisks` 在删除前重新校验风险（若出现新增风险则刷新通知要求再次确认；仅当从超时/错误通知显式确认时才允许 `allowUninspectedForce`）。

### 5. 对 Git 与 GitHub 插件的影响

`plugins/vcs` 注册一个 `worktree` provisioner，而不是在 `session.create.before` 中创建 worktree，也不再为这一选择贡献 `agent.session.createOptions`。它的 `release` 实现现有 **Remove Worktree** 的安全规则，且仅删除本地 worktree（绝不删除远端分支）：遵循标准 Git clean 语义（`dirtyCount === 0`，即 `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none` 无任何已跟踪修改或未被忽略的未跟踪文件；所有被 `.gitignore` 忽略的文件在异步清理扫描中视为可清理/不阻塞，与非强制 `git worktree remove` 行为一致）且零未推送提交（`ahead === 0`，即已推送至上游/远端或已合并）的干净 worktree 属于无风险，而任何未提交改动、已初始化子模块、锁定状态或 `ahead > 0` 都会作为风险报告（仅在显式确认如 **Delete anyway** 后才使用 `force: true`）。强制释放（`force: true`）会带超时执行 `git worktree remove --force --force`，仅在同时通过托管根目录校验（`assertInsideManagedRoot`）以及与 `state.commonDir` 的双向 linked-worktree 归属校验后才在 Git 失败或超时时执行直接目录与 `.git/worktrees/<name>` 兜底清理（保留被替换的独立仓库或归属不明确的目录）；当未显式传入选项时严格遵循 `worktreeDeleteBranchDefault`（`always` 强制删除、`never` 保留、`when-safe` 仅删除已合并/可达的安全分支并保留未合并分支）。若用户需要保留被 `.gitignore` 忽略的文件（如本地草稿或 `.env.local`），应选择 **Keep Files** 或将其放在一次性 worktree 之外。托管 worktree 的供给与身份状态（`repoRoot`、`commonDir`、`branch`、`baseRef`、`branchCreatedByCherry`、`managedRoot`）存储在宿主列 `agent_workspace_environment.provisioner_state_json` 中（跨 `plugin.clear_data` 保留），其中 `managedRoot` 记录创建时校验过的根目录，保证即便触发过 `Clear Data` 或更改 `worktree.rootDir` 设置后仍可正常释放。

宿主将 `ctx.paths.userAssets` 映射到 `CHERRY_HOME/worktrees`，为 GitHub 保留独立的 `CHERRY_HOME/repos`。这两个目录属于用户，清除数据和卸载插件都必须保留。旧 `ctx.paths.data/worktrees` 仅用于识别和释放已有环境。完整登录环境可能含有凭据，`ctx.system.shellEnv()` 仅限可信内置实现。第三方需要宿主授权执行。Git 使用来自 `ctx.system.shellEnv()` 的环境变量与 `ctx.system.findExecutable('git')` 解析的可执行文件运行，使 GUI 启动也能拿到用户登录 shell 的 `PATH`。此外，`Clear Data` 会保护该插件记录过的全部 `agent_workspace_environment` 路径（包含以 `keepFiles` 释放后留在旧 `ctx.paths.data/worktrees` 下的目录），对齐 [模块边界与统一插件系统](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md)。它们是 `ServerPluginContext` 上的首批文件系统与系统能力；持久化 Spec 将其推迟到有真实消费者时落地，本 provisioner 即为该消费者。用户选择的 `targetBranch` 覆盖值（同时覆盖 worktree 与非 worktree Git Session）以及非 worktree Git 绑定仍存放在会话级实体状态（`ctx.storage.entity`）中。

## Alternatives considered

- **`session.create.before` 创建 worktree 并注册 `type: 'user'` 工作区**：否决，因为宿主无法隐藏、分组或清理一个它不知道是执行环境的目录，而且每个隔离插件都要重新实现取消、回滚和释放。
- **在 `agent_workspace` 上叠加 `type = 'derived'`、`parent_id`、`origin` 和 `released_at`**：否决，因为这把逻辑用户工作区与可销毁执行环境混在一张表里，需要在选择器和侧边栏分组中到处过滤 `derived` 记录，触发 `agent_workspace` 的 SQLite 建表重建迁移，并阻碍未来多目录演进。
- **插件在 `ctx.storage` 中自行管理所有环境记录，并提供自己的清理 UI**：否决，因为 Session 回收站、清理和 Agent 删除都是宿主流程；插件只能事后响应，而确认应放在宿主的永久删除对话框中。
- **Session 移入回收站时删除目录**：否决，因为回收站可撤销，而 worktree 可能保存着未提交改动的唯一副本。
- **在 `agent_workspace_environment` 上增加 Git 专属列（`branch`、`repo_common_dir`）**：否决，因为宿主必须与 VCS 无关；插件专属状态存放在插件实体状态中。

## Verification

- AC1 — `migrations/sqlite-drizzle/0056_agent_workspace_environment.sql` 与 `src/main/data/db/schemas/agentWorkspaceEnvironment.ts` 新增 `agent_workspace_environment` 表和可空 `agent_session.environment_id` 且保持 `agent_workspace` 不变；由 `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts` 与 `src/main/data/services/__tests__/AgentWorkspaceService.test.ts` 覆盖。
- AC2 — `src/main/ai/agents/WorkspaceEnvironmentService.ts` 与 `plugins/vcs/src/server/worktreeProvisioner.ts` 在单事务内原子提交 `agent_workspace_environment`、Session 绑定与可选 `entityWrites`，并实现取消与回滚补偿；由 `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts` 与 `plugins/vcs/src/server/__tests__/worktreeProvisioner.test.ts` 覆盖。
- AC3 — `src/main/ai/agents/WorkspaceEnvironmentService.ts` 与 `src/main/data/services/AgentWorkspaceEnvironmentService.ts` 强制检查活跃/可恢复 Session 引用、非强制风险拒绝、停用态 `keepFiles`、释放时清空 `provisioner_state_json` 及跨 `plugin.clear_data` 保留；由 `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts` 与 `plugins/vcs/src/server/__tests__/worktreeProvisioner.test.ts` 覆盖。
- AC4 — `src/main/ai/agents/WorkspaceEnvironmentService.ts` 的异步清理与批量扫描在有界超时内执行单次 `inspectRelease` + `release` 仅释放未引用且无风险的环境，在存在风险、超时或错误时发出 `agent.workspace.environment.cleanup_failed` 供用户通过 **Delete anyway** 强制删除（`src/renderer/hooks/useWorkspaceEnvironmentCleanupNotification.tsx`），移入回收站绝不释放；由 `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts`、`src/renderer/components/chat/__tests__/DeleteConversationOwnerConfirmDialog.test.tsx` 与 `src/renderer/hooks/__tests__/useWorkspaceEnvironmentCleanupNotification.test.tsx` 覆盖。
- AC5 — `src/renderer/pages/agents/components/WorkspaceEnvironmentAction.tsx`、`src/renderer/pages/agents/components/ForkSessionDialog.tsx`、`src/renderer/utils/agentPluginSlots.ts` 与 `src/renderer/components/plugins/versionControl/addVersionControls.tsx` 接入 `agentWorkspaceProvisionerOptionsSlot` 与 `agentWorkspaceInlineStatusSlot`；由 `src/renderer/pages/agents/components/__tests__/WorkspaceEnvironmentAction.test.tsx`、`src/renderer/pages/agents/components/__tests__/ForkSessionDialog.test.tsx` 与 `src/renderer/components/plugins/versionControl/__tests__/GitBranchStatusPill.test.tsx` 覆盖。

## Consequences

- 一直被禁用的插件会让它的环境目录只能通过 `keepFiles` 释放；宿主能列出它们，但无法删除自己不理解的文件。
- 如果插件在返回前崩溃，`provision` 可能留下不完整的目录；由于宿主从未得知路径，这种清理留在插件内部。
- Main 和 Renderer 中的执行目录消费者必须读取 `getSessionWorkingDirectory(session)` 而不是直接读取 `session.workspace.path`，以确保隔离 Session 的运行、文件检查和提示词构建作用于 `session.environment.path`，而逻辑分组继续使用 `session.workspace`。
- 删除包含未合并/未提交改动的环境之父级 `agent_workspace` 时，该目录将以 `workspace_id = NULL` 未释放状态留在磁盘且不出现在工作区列表中，直到手动删除或由后续孤儿环境管理视图回收；非强制 `git worktree remove` 也会移除干净工作树内被 `.gitignore` 忽略的文件，除非通过 **Keep Files** 保留。
