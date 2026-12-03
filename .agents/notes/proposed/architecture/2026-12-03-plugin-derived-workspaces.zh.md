# Agent Note: 插件派生的 Agent 工作区

Status: proposed

[English](2026-12-03-plugin-derived-workspaces.md) | 中文

## Problem

[Git 与 GitHub 插件](../feature/2026-12-03-git-github-plugins.md)需要让 Session 运行在隔离的 Git worktree 中。该 Spec 在 `session.create.before` 中创建 worktree，把它注册为普通的 `type: 'user'` `agent_workspace`，并把绑定关系保存在插件实体状态里。这样宿主无法把这个目录与用户自己选择的文件夹区分开：

- worktree 会作为一个无关项目出现在工作区选择器和侧边栏分组中，而不是归在它来源的仓库下；
- 没有任何一方负责它的生命周期结束：将 Session 移入回收站或永久删除、清空回收站、删除 Agent，目录都会留在磁盘上，直到用户找到插件专属的 **Remove Worktree** 操作；
- 其他隔离机制（另一种 VCS 如 `jj`、写时复制克隆、容器卷）都得在各自插件里重建同一套创建、取消、回滚、风险检查和清理流程。

[插件持久化](2026-12-03-plugin-persistence.md)底座已经能在宿主实体创建的同一事务中提交插件状态（`PluginEntityWriteIntent`），但对于创建前 transform hook 创建的外部资源，在 Session 之后被删除时该怎么处理，宿主没有自己负责的答案。

## Proposal

### 1. 宿主拥有的派生工作区记录

- `agent_workspace.type` 新增 `'derived'`，并新增三个仅该类型使用的可空列：`parent_id`（派生来源的用户工作区，`ON DELETE SET NULL`）、`origin`（`<pluginId>:<provisionerId>`，当且仅当 `type = 'derived'` 时必填）和 `released_at`。
- 派生工作区不出现在工作区选择器中；其 Session 归入父工作区分组并带有派生标记。Session 使用普通的 `{ type: 'user', workspaceId }` 来源绑定，因此分叉、复用和自主工具会把未释放的派生工作区当作用户工作区。已释放的派生工作区拒绝新建 Session，仅作为历史保留。
- 宿主从不解释目录内容。它只记录哪个插件拥有该目录，并在每次目录操作时询问该插件。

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

- `provision` 在写事务之前、事务之外运行，响应 `ctx.signal`，并通过 `onProgress`（`agent.workspace.derived.progress`）报告进度。
- 宿主在 provision 前用 `optionsSchema` 校验 `options`，每次读取时用 `stateSchema` 校验已存储的 `state`，因此两者的结构都由插件掌控。
- Renderer 插槽 `agentWorkspaceProvisionerOptionsSlot`（`@cherrystudio/plugin-sdk/ui/agent`）让插件在空 Session 输入框下方的工作区模式选择器旁渲染受控的内联选项控件（`{ parentPath, value, onChange, disabled }`，例如选择基准引用）；没有贡献时宿主以 `{}` 直接 provision。
- Renderer 插槽 `agentWorkspaceInlineStatusSlot`（`@cherrystudio/plugin-sdk/ui/agent`）让插件在空 Session 处于当前工作副本或已有派生工作区时，在同一控制条中渲染紧凑的内联工作区状态（`{ workspacePath, workspaceType }`，例如当前 VCS 分支）。

### 3. 创建、取消与原子提交

`DerivedWorkspaceService`（Main，`agent.workspace.derived.*` IpcApi 路由）负责派生工作区的创建与 Session 绑定：

1. `agent.workspace.derived.list_by_parent` 列出某个父用户工作区下尚未释放的派生工作区，使空 Session 可以切换到并复用已有派生工作区（通过 `AgentSessionService.setWorkspace`），或切回父工作副本而不删除派生工作区。
2. 通过 `agent.workspace.derived.create_session` 创建新的派生工作区（接受可选 `sessionId`，从而允许 UI 将 provision 推迟到用户发送第一条消息时执行，避免组件重挂载或留下孤儿占位会话）：解析 provisioner、校验选项并调用 `provision`。相同 `operationId` 的并发调用共享一次运行；`agent.workspace.derived.cancel` 会中止它。
3. 在同一个 `withWriteTx` 中插入派生工作区记录，绑定既有的空 `sessionId`（断言 0 条消息）或插入新 Session，然后调用 `applyEntityWriteIntentsTx`，写入宿主的 `created-workspace` intent（保存 provisioner 状态，namespace 为 `agent.workspace.provisioner`，key 为 provisioner id）以及插件自己的 `entityWrites`（例如 `created-session` 上的 `worktree` 绑定），全部打上 provisioner 经过校验的 `pluginId`。
4. 如果在 `provision` 返回 `{ path, state }` 之后运行被取消或事务抛错，宿主调用 `rollback` 确保不会留下孤儿目录；如果 `provision` 自身在返回前因取消或异常中止，provisioner 必须在拒绝之前自行清理已创建的部分外部资源。

这样无需 `session.create.before` hook 就满足了持久化 Spec 的同事务规则：provisioner 是唯一创建外部资源的一方，而补偿由宿主负责。

### 4. 释放

- `inspectRelease(workspaceId, excludeSessionId?)` 报告是否仍有未永久删除的绑定 Session（包括活跃、收尾中，或处于回收站/归档中仍可恢复的 Session，排除 `excludeSessionId`）引用该工作区（`inUse`）、提供该目录的插件是否处于激活状态（`available`），以及插件给出的 `risks`（未提交的改动、未推送的提交）和释放 `options`。
- `release(workspaceId, { keepFiles, force, options })` 要求该工作区不再被任何未永久删除的 Session 引用（所有关联 Session 均已永久删除）。`keepFiles` 只设置 `released_at`，把目录留给用户，插件未激活时也可使用。否则由插件的 `release` 删除目录；没有 `force` 时，只要存在风险宿主就拒绝。provisioner 状态与设置 `released_at` 在同一事务中删除。
- 把 Session 移入回收站从不释放其工作区。当不存在其他未永久删除的引用 Session 时，永久删除确认对话框提供**删除**（仅在没有风险时默认勾选，并列出风险）或**保留**。
- 批量清理（`purgeSessions`、保留期清理、连同 Session 永久删除 Agent）是仅限无引用且**零风险**派生工作区的显式确认例外：全部 Session 永久删除后，扫描仅自动释放剩余引用数为 0 且 provisioner 报告无风险的派生工作区；凡存在风险的继续保留在磁盘上。

### 5. 对 Git 与 GitHub 插件的影响

`plugins/vcs` 注册一个 `worktree` provisioner，而不是在 `session.create.before` 中创建 worktree，也不再为这一选择贡献 `agent.session.createOptions`。它的 `release` 实现现有 **Remove Worktree** 的安全规则（工作区有改动和 `ahead > 0` 作为风险，确认后才使用 `--force`）。它的状态（仓库、分支、基准引用）就是以插件 id 存放在派生工作区上的 provisioner 状态，因此 worktree 不需要单独的 Session 绑定。

Worktree 位于 `ctx.paths.data/worktrees` 下，Git 使用 `ctx.system.shellEnv()` 提供的环境和 `ctx.system.findExecutable('git')` 找到的可执行文件运行，因此从图形界面启动时也能拿到用户登录 shell 的 `PATH`。这是 `ServerPluginContext` 上首批文件系统与系统能力；持久化 Spec 将它们推迟到真正的使用方出现，而这个 provisioner 就是那个使用方。非 worktree 的 Git Session 仍照旧通过 `ctx.storage.entity` 写入绑定。

## Alternatives considered

- **`session.create.before` 创建 worktree 并注册 `type: 'user'` 工作区**（当前 Git Spec）：否决，因为宿主无法隐藏、分组或清理一个它不知道是派生出来的目录，而且每个隔离插件都要重新实现取消、回滚和释放。
- **插件在 `ctx.storage` 中自行管理所有派生目录的记录，并提供自己的清理 UI**：否决，因为 Session 回收站、清理和 Agent 删除都是宿主流程；插件只能事后响应，而确认应放在宿主的永久删除对话框中。
- **Session 移入回收站时删除目录**：否决，因为回收站可撤销，而 worktree 可能保存着未提交改动的唯一副本。
- **在 `agent_workspace` 上增加 Git 专属列（`branch`、`repo_common_dir`）**：否决，因为宿主必须与 VCS 无关；插件专属状态存放在插件实体状态中。

## Acceptance criteria

- AC1 — 迁移后的已有数据库接受带 `parent_id`、`origin` 和 `released_at` 的 `type = 'derived'` 记录，拒绝缺少 `origin` 的派生记录，且已有记录在 `setupTestDatabase()` 下保持不变 (verification: unit)
- AC2 — 通过 provisioner 创建 Session 时，派生工作区、Session、provisioner 状态和插件的 `entityWrites` 在同一事务中提交；`provision` 返回后取消或提交失败会调用 `rollback` 且不留下任何记录，而 `provision` 返回前取消或失败则由 provisioner 自身清理已创建的部分外部资源 (verification: unit)
- AC3 — 只要仍有未永久删除的 Session（含回收站/归档中可恢复的 Session）引用该工作区就拒绝释放，在未 `force` 时拒绝已报告的风险，插件未激活时支持 `keepFiles`，并随 `released_at` 删除 provisioner 状态 (verification: unit)
- AC4 — 批量清理只释放未被引用且 provisioner 报告无风险的派生工作区；移入回收站从不释放 (verification: unit)
- AC5 — Agent UI 在用户工作区或派生工作区的空 Session 输入框下方提供内联控制条，可在当前工作副本、适用的 provisioner（推迟至发送首条消息时创建，并显示可取消的进度）及已有的未释放派生工作区之间切换；通过 `agentWorkspaceProvisionerOptionsSlot` 渲染内联选项、通过 `agentWorkspaceInlineStatusSlot` 渲染内联状态；把派生 Session 归入父工作区分组；永久删除对话框提供删除或保留并列出插件给出的风险 (verification: renderer)

## Risks

- 一直被禁用的插件会让它的派生目录只能通过 `keepFiles` 释放；宿主能列出它们，但无法删除自己不理解的文件。
- 如果插件在返回前崩溃，`provision` 可能留下不完整的目录；由于宿主从未得知路径，这种清理留在插件内部。
- 新增工作区类型会影响工作区选择器、Session 分组和自主工具中的每个 `type` 分支；每处都必须在读取时把 `derived` 当作 `user`，并把它排除在选择之外。
