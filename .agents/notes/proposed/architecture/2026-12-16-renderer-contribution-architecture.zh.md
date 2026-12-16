# Agent Note: 统一渲染层 Contribution 内核、包边界与会话 Fork 目标编排

Status: proposed

[English](2026-12-16-renderer-contribution-architecture.md) | 中文

## Problem

在 [Renderer Architecture](../../../../docs/dev/references/architecture/renderer.md) 与 [模块边界](2026-12-02-plugin-module-boundaries.md) 所约束的体系下，Cherry Studio 渲染层目前同时并存三套互不打通的扩展机制：

1. **静态封闭的命令/菜单注册表**：[menus.ts](../../../../src/shared/utils/command/menus.ts) 在编译期写死 `MenuLocation` 与 `MENU_CONTRIBUTIONS`，不支持动态注册、`Disposable` 卸载、一等子菜单目标、`toggled` 表达式或 `disabledReason`；同时 [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx) 在任意上下文键变更时都会重建并广播整张 `Map`。
2. **强绑定组件闭包的会话/消息 `ActionRegistry`**：[sessionItemActions.tsx](../../../../src/renderer/components/chat/actions/sessionItemActions.tsx)、[messageMenuBarActions.tsx](../../../../src/renderer/components/chat/messages/frame/messageMenuBarActions.tsx) 与 [topicContextMenuActions.tsx](../../../../src/renderer/components/chat/actions/topicContextMenuActions.tsx) 通过 [actionRegistry.ts](../../../../src/renderer/components/chat/actions/actionRegistry.ts) 解析，把 30 余个组件回调打包进 `TContext`、把子菜单写死在 `children` 数组且无响应式更新；而 [ResourceListActionContextMenu.tsx](../../../../src/renderer/components/chat/actions/ResourceListActionContextMenu.tsx) 只能借壳 `location="webcontents.context"` 与 `actionsToCommandMenuExtraItems` 硬塞进 [CommandMenus.tsx](../../../../src/renderer/components/command/CommandMenus.tsx)。
3. **尚未桥接的插件 UI 运行时与错位 Slot**：[uiPluginRegistry.ts](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) 收集的 `ctx.commands` 既未接入宿主菜单与快捷键，也无法接收可序列化命令目标；缺少与静态 Manifest 对齐的声明式菜单/快捷键贡献入口（及 `onCommand` 懒激活）；在 [plugin-sdk 智能体 UI](../../../../packages/plugin-sdk/src/ui/agent/index.ts) 中把非视图数据源 `agentDiffSourceSlot` 强行归为 React Slot；并且缺少 Orca 式的安全护栏（`execution` 分级校验、hook 失败语义、outbound 执行面/手势/所有权门控与第三方纯数据选项 schema）。
4. **孤立的工作区能力查询与不可选环境的会话 Fork**：[WorkspaceEnvironmentAction.tsx](../../../../src/renderer/pages/agents/components/WorkspaceEnvironmentAction.tsx) 将 `useWorkspaceEnvironmentBarData` 私有在空会话控制条内，未与 `SessionItem` 右键菜单、`MessageFooter` 及多窗口共享；同时 [AgentSessionForkOperations.ts](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) 与 [AgentSessionForkService.ts](../../../../src/main/data/services/AgentSessionForkService.ts) 无条件继承源会话工作环境，缺少宿主受控的目标选择（`currentDir` vs 新建隔离环境）、WAL 保护的插件回滚以及 `ForkSessionDialog`。

本文对 [模块边界](2026-12-02-plugin-module-boundaries.md) 第 3 节（统一渲染层 Contribution 内核、包边界与执行护栏）作出部分细化与演进，并扩展 [插件供给工作区环境](2026-12-03-plugin-derived-workspaces.md)（跨窗口共享工作区能力目录与事务化会话 Fork 目标编排），同时承接 [Renderer Architecture](../../../../docs/dev/references/architecture/renderer.md) 与 [Shared Layer Architecture](../../../../docs/dev/references/architecture/shared-layer.md)。

## Proposal

### 1. 三个渲染层核心引擎 + 通用泛型 `ExtensionPoint<T>`

否决在核心层维护中心化的 UI `kind` 联合枚举（`'slot' | 'panel' | 'previewer' | 'status-item'`）。渲染层 Contribution 内核严格只保留**三个正交的运行时引擎**（配合每插件绑定的 `i18n` 与 `settings`），仅按“是否需要宿主跨领域独立调度/求值引擎”来划分：

| 引擎 / 原语 | 归属 | 核心语义 |
|---|---|---|
| `CommandService`（+ `KeybindingService`） | 宿主命令调度器（`src/renderer/services/command/`） | 内置强类型 `BuiltinCommandId` + 插件命名空间 `plugin.<pluginId>.<id>`、可序列化 `CommandTarget` DTO（满足 `structuredClone`）、`FocusScope` 与显式目标路由、`onCommand` 懒激活、命令层自带确认/参数弹窗（天然兼容 Native OS 菜单），以及白名单非事务命令的 `replaces`（2 s 超时自动回退） |
| `MenuRegistryService` + `ContextKeyStore` | 宿主菜单与上下文求值引擎（`src/renderer/services/command/`） | 正式 `MenuId`（`agent.session.context`、`agent.message.footer`、`agent.message.context`、`topic.context`、`command.palette` 等）、一等 `Submenu` `MenuId`（支持 `collapseSingle: true`）、`command` / `submenu` / `dynamic` 三类条目、四维状态（`when` 控制 `visible`、`precondition` 控制 `enabled`、`disabledReason`、`toggled`）、关闭态零订阅、基于 `extractReferencedKeys` 的按引用键精准订阅，以及菜单打开期间的 `createOverlay` 行级上下文叠加 |
| `ExtensionRegistry`（`ExtensionPoint<T>`） | 按领域 Token 索引的通用注册表（`defineExtensionPoint<T>(id, policy?)`） | 替代此前把非视图提供器也叫 `SlotToken` 的做法（例如将 `agentDiffSourceSlot` 正名为纯数据源点 `agentDiffSourcePoint`）；内核仅负责按 `id` 存取、排序、执行 `maxPerPlugin` / `cardinality` 配额与 `Disposable` 销毁，完全不感知 `T` 的业务形态 |

渲染形态差异一律下沉到**需要 UI 呈现的扩展点 Payload 契约自身**，不再放进顶层 `kind` 分支：

```ts
export type ViewRenderer<TProps> =
  | { readonly mode: 'schema'; readonly schema: DeclarativeOptionsSchema }
  | { readonly mode: 'declarative'; readonly entry: string }
  | { readonly mode: 'component'; readonly component: ComponentType<TProps> }
  | { readonly mode: 'webview'; readonly entry: string; readonly whenHidden?: 'close' | 'keep' }
```

仅 Bucket 0 内置插件可提交 `mode: 'component'`；第三方插件走 `schema`、`declarative` 或 `webview`（`whenHidden` 默认 `'close'`），宿主 `<SlotOutlet>` 统一为挂载项包上 `ErrorBoundary` 与 `PluginScopeProvider`。

### 2. 包边界、服务依赖 DAG 与文件组织

严格遵守 [Renderer Architecture](../../../../docs/dev/references/architecture/renderer.md) 与 [Shared Layer Architecture](../../../../docs/dev/references/architecture/shared-layer.md) 的封闭顶层目录与单向依赖 DAG：宿主核心 `command/` 服务与 `@shared` 均不得导入 `@cherrystudio/plugin-sdk`。

| 包 / 层级 | 准入规则 | 本架构下的新增/调整项 | 严禁放入的内容 |
|---|---|---|---|
| `@cherrystudio/protocol`（`packages/protocol/`） | 零运行时代码/零依赖的纯 TypeScript 类型，同时被宿主与 `plugin-sdk` 消费 | `src/domain/commandTarget.ts`（`CommandTarget`）、`src/ui/menu.ts`（`MenuId`、受控 `IconToken`、`MenuContributionDescriptor`、`DeclarativeOptionsSchema`） | 运行时逻辑、Zod、React 组件、宿主内部实现或具体领域 SPI |
| `@shared`（`src/shared/`） | 同时被 `main` 与 `renderer` 真实消费；仅限无状态纯函数/类型/蓝图 | [contextExpr.ts](../../../../src/shared/utils/command/contextExpr.ts) 中的纯函数 `extractReferencedKeys(expr)`、支持 `disabledReason`/`toggled` 的 `CommandMenuState`、`MenuRegistry` 的 `submenu`/`collapseSingle`/`dynamic` 蓝图，以及 [ai.ts](../../../../src/shared/ipc/schemas/ai.ts) 中 `ai.agent.session.fork` 的 `targetEnvironment` schema | 任何导出单例实例或纯渲染层状态目录 |
| `@cherrystudio/plugin-sdk`（`packages/plugin-sdk/`） | 通过“第二插件测试”的领域中立宿主契约 | `defineExtensionPoint`、`ExecutionProfile`（`data` / `declarative` / `sandboxed-ui` / `trusted-worker`）、`HookOnErrorMode`；`defineMenu`、`UiPluginContext`（`commands`、`menus`、`keybindings`、`contribute`、`i18n`）；Agent 域 Menu/Point Token、`AgentWorkspaceProvisioner.provision` 的可选 `source` 上下文，以及 `agentWorkspaceProvisionerOptionsSlot` 的 `schema` / `intent` / `sourceWorkingDirectory` 双轨能力 | `@renderer/*` / `@main/*` / `@shared/*` 导入、具体插件 ID 或中心化 `kind` 开关 |
| `src/renderer/` | 渲染层运行时单例、UI 外壳、Hooks、能力投影与宿主业务域贡献 | `services/command/`（`ContextKeyStore`、`CommandService`、`MenuRegistryService`）、`services/plugins/pluginContributionBridge.ts`、`services/agents/WorkspaceEnvironmentCatalogService.ts`、`components/plugins/SlotOutlet.tsx` + `DeclarativeOptionsRenderer.tsx`、`pages/agents/contributions/`、`pages/agents/components/ForkSessionDialog.tsx` | `registerBuiltinUiPlugins.ts` 之外直接导入 `plugins/*`，或 `services/command/` 反向依赖 `plugin-sdk` |
| `plugins/*` | 具体内置插件实现 | 仅消费 `@cherrystudio/plugin-sdk` 公开 subpath 的 `WorktreeBaseRefPicker`、`GitBranchStatusPill`、`worktreeProvisioner` | 导入 `@renderer/*`、`@main/*`、`@shared/*` 或绕过 SDK 直接导入 `@cherrystudio/protocol` |

`src/renderer/` 内部服务与消费者保持严格的向下无环图：

```text
Layer 2: pages/<domain>/contributions/ (e.g. agents Fork/Session/Message + ForkSessionDialog)
            │                      │
            ▼                      ▼
Layer 3: components/command/   services/agents/WorkspaceEnvironmentCatalogService.ts
         hooks/command/         (IPC broadcasts only; 0 deps on command/ or plugins/)
            │
            ▼
         services/plugins/pluginContributionBridge.ts  (only bridge to @cherrystudio/plugin-sdk)
            │
            ▼
         services/command/  (ContextKeyStore, CommandService, MenuRegistryService; 0 plugin-sdk deps)
            │
            ▼
Layer 4: @shared/utils/command, @shared/types/command, @cherrystudio/protocol/ui/*, @cherrystudio/ui
```

当 `sessionItemActions`、`messageMenuBarActions` 与 `topicContextMenuActions` 迁入正式 `MenuId` 与域级命令处理器后，旧有的 `src/renderer/components/chat/actions/{actionRegistry,actionTypes,actionMenuItems,ActionMenu}` 及占位符 `location="webcontents.context"` 整体退场。`oxlint.config.mts` 与包边界测试将机械禁止 `services/command/`、`hooks/command/` 和 `components/command/` 导入 `plugin-sdk` 或 `services/plugins/`，并禁止 `services/agents/` 导入 `command/` 或 `plugins/`。

### 3. 对齐 VS Code 与 Orca 的执行、Hook 与 HostBridge 护栏

- **静态声明与按需懒激活**：Manifest 中的 `contributes`（`commands`、`menus`、`submenus`、`keybindings`、`settings`、`themes`、`i18n`）在启动期以零插件代码执行方式注入 `MenuRegistryService`、`KeybindingService` 与 `CommandService`；执行未激活插件命令前由内核调用 `ensureActivated('onCommand:' + commandId)`。
- **执行层级与单一事实源校验**：加载 Manifest 时硬性校验 `execution: 'data' | 'declarative' | 'sandboxed-ui' | 'trusted-worker'`，拦截越权声明的 Hook、运行时命令或组件视图；Manifest schema 与 `engines` 最低版本门槛由单一 Zod 源自动生成。
- **封闭 Hook 错误语义**：主进程 Hook 显式声明 `onError: 'pass' | 'deny'`（fail-closed 拒绝时错误信息必须指名拒绝插件），且宿主仅等待 Manifest 中显式声明该 Hook 的插件。
- **Outbound HostBridge 安全门控**：对调用执行面（`worker`、`panel`、`editor`）鉴权、强制参数 `.strict()` 校验、对跳转外链/保存文件/自动发消息强制瞬态用户手势激活与限流、对操作宿主或他人创建资源的变更要求用户二次确认、记录 `plugin:<id>` 审计日志，并提供同步能力探测（`has` + API 版本）。
- **受控动作替换（`replaces`）与声明式状态**：仅允许对显式白名单内的非事务性 UI/导航命令使用 `replaces`（严禁覆盖 `fork`、`delete`、持久化等核心事务命令），配合 2 s 超时自动回退宿主原版、非重入宿主调用、先装优先及设置开关。未来声明式面板（`mode: 'declarative'`）配套提供作用域化状态原语 `atom(key, init, { persist: 'memory' | 'plugin' | 'workspace' | 'storage', version, migrate })`。

### 4. 共享工作区能力目录与事务化会话 Fork 目标编排

由于 `driver.fork(...)` 执行原生 runtime checkpoint 前 `targetCwd` 必须已在磁盘就绪，且插件无法在菜单回调或 `session.fork.before` hook 内参与宿主数据库原子提交，会话 Fork 的环境选择采用宿主统筹编排：

1. **跨窗口 `WorkspaceEnvironmentCatalogService`**：将 [WorkspaceEnvironmentAction.tsx](../../../../src/renderer/pages/agents/components/WorkspaceEnvironmentAction.tsx) 中的 `useWorkspaceEnvironmentBarData` 抽离为按 `workspaceId` 缓存的共享投影（`{ provisioners, environments }`），由主进程 IPC 广播（`agent.workspace.environment.changed` 与 `plugin.state.changed`）驱动失效，同时服务空会话控制条、`SessionItem` 右键菜单、`MessageFooter` 与 `ForkSessionDialog`，消除按行重复探测 `isApplicable`。
2. **Fork 目标契约与 UI 投影**：
   - 在 [ai.ts](../../../../src/shared/ipc/schemas/ai.ts) 的 `ai.agent.session.fork` 入参中扩展可选 `targetEnvironment`：`{ kind: 'inherit' } | { kind: 'workspace-root' } | { kind: 'existing'; environmentId: string } | { kind: 'provision'; pluginId: string; provisionerId: string; options: unknown }`（默认 `'inherit'`）。
   - 宿主将缓存的 `provisioners` 投影为 `MenuId = 'agent.session.forkTargets'` 下的动态菜单项（`collapseSingle: true`），分别挂载到 `agent.session.context` 与 `agent.message.footer`。选中直达项时静默派发 `agent.session.fork`；选择带自定义参数项时唤起宿主 `ForkSessionDialog`，内部通过 `<SlotOutlet>` 渲染 `agentWorkspaceProvisionerOptionsSlot`（扩展可选 `intent: 'create' | 'fork'`、`sourceWorkingDirectory` 及双轨 `schema`）并承接进度与取消操作。
   - 为 `AgentWorkspaceProvisioner.provision` 增加可选只读 `source?: { kind: 'fork'; workingDirectory: string; environmentState?: TState }`，使 `plugins/vcs` 能准确解析源会话当前分支与环境状态。
3. **[AgentSessionForkOperations.ts](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) 的宿主 Saga 不变量**：
   - 将 `targetEnvironment`（或显式 `operationId`）纳入 Fork 去重键，避免面向不同目标环境的并发 Fork 误合并。
   - 先执行边界校验与 `optionsSchema` 验证，再通过 `PluginRegistryService.runPluginOperation` 获得插件生命周期保护并调用 `provision`；在调用 `driver.fork(targetCwd)` 之前，先把新建环境身份（`{ pluginId, provisionerId, path, state }`）持久化写入 `AgentSessionForkResources` WAL。
   - 若提交前崩溃，`recoverOnce()`（在主进程 `onInit()` 早于插件激活时运行）对携带已供给环境的未提交 journal **保留而非丢弃**，待所属插件激活后再补触发 `rollback`。
   - 在 [AgentSessionForkService.ts](../../../../src/main/data/services/AgentSessionForkService.ts) 的单一 `withWriteTx` 中完成 `source_changed` 校验后，原子提交新建 `agent_workspace_environment`、新 `agent_session`（绑定所选 `environmentId` 或 `null`）、克隆消息/上下文/checkpoint 与 `entityWrites`；取消或失败时由 `cleanup()` 联合清理 fork 产物并调用 `provisioner.rollback`。
   - 保持语义正交：Runtime Fork 仅将**对话历史**截断至目标 `messageId`，而工作区供给决定新工作区目录的**代码基线**（例如所选 `baseRef`），绝不隐式把磁盘文件回滚到过去消息时刻。

### 5. 分阶段实施路线

1. **阶段 1（渲染层核心内核）**：落地 `services/command/`（`ContextKeyStore`、`CommandService`、`MenuRegistryService`）、`extractReferencedKeys` 与 `packages/protocol` 纯 UI 类型，完成 `CommandMenus` 与 `CommandProvider` 零 `plugin-sdk` 依赖对接。
2. **阶段 2（插件桥接与安全护栏）**：实现通用 `ExtensionPoint<T>` 并将 `agentDiffSourcePoint` 正名归位，接入 `PluginContributionBridge`、静态 Manifest 加载与 `onCommand` 懒激活、`execution` 等级校验、`whenHidden`、`replaces` 回退与 HostBridge 门控。
3. **阶段 3（退场 `ActionRegistry`）**：将 `SessionItem`、`MessageFooter` 与 `Topic` 菜单分批迁入正式 `MenuId` 与域级命令处理器，整体移除 `actionRegistry.ts`、`actionsToCommandMenuExtraItems` 与占位 `webcontents.context`。
4. **阶段 4（共享目录与 Fork 目标编排）**：上线跨窗口失效的 `WorkspaceEnvironmentCatalogService`、`agent.session.forkTargets` 子菜单与 `ForkSessionDialog`，以及 `AgentSessionForkOperations` 的事务化 `targetEnvironment` 供给与崩溃恢复。

## Alternatives considered

- **在核心 SDK 与桥接路由维护封闭 `ContributionKind` 联合枚举（`'slot' | 'panel' | 'previewer' | 'status-item'`）**：否决，因为内核对这些形态执行完全一致的存储、配额与卸载逻辑，这只是把业务位置硬编码成中心化 `switch`，违背开闭原则且无法通过“第二插件测试”。
- **允许隔离插件直接往右键/消息菜单注入 `Fork in Worktree` 动作，或在 `session.fork.before` hook 创建 worktree**：否决，插件既拿不到宿主 Fork 资格与 checkpoint 状态，又会在多个隔离插件并存时造成入口分裂、破坏 Native OS 菜单一致性并脱离宿主 WAL、单事务与联合回滚。
- **通过 `extraItems` 长期把 `ActionRegistry` 外挂在 `CommandContextMenu` 上**：否决，30 余个闭包的胖 `TContext` 无法在跨窗口、声明式插件与 `onCommand` 懒激活体系下安全演化。
- **像 Orca 那样在宿主核心硬编码 Git worktree 创建，而不是保留 VCS 无关的 `AgentWorkspaceProvisioner`**：否决，这会把核心宿主表结构与 Fork 事务绑死在 Git 上，阻碍 `jj`、写时复制克隆或容器环境扩展。
- **在 [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx) 中维持整张 `Map` 级别的 React Context 广播**：否决，一旦接入列表级 `session.*` 与插件上下文键会再次引发订阅风暴和无谓重渲染。

## Acceptance criteria

- AC1 — `@cherrystudio/protocol` 零运行时新增类型（`CommandTarget`、`MenuId`、`MenuContributionDescriptor`、`DeclarativeOptionsSchema`）与领域中立的 `@cherrystudio/plugin-sdk` 扩展原语通过边界依赖测试且无 VCS/具体插件词汇泄漏，且 Oxlint 机械阻止 `services/command/`、`hooks/command/` 与 `components/command/` 导入 `plugin-sdk` 或 `services/plugins/` (verification: unit, lint)
- AC2 — `ContextKeyStore` 仅在变更键被菜单/快捷键表达式引用时通知订阅者（`extractReferencedKeys`），支持菜单打开期间的行级 `createOverlay` 求值，且未打开的右键菜单与消息底部菜单保持零订阅 (verification: unit, renderer)
- AC3 — `MenuRegistryService` 与 `CommandService` 在 Cherry 与 Native OS 双端菜单中正确求值正式 `MenuId`、带 `collapseSingle` 的一等子菜单、动态投影及四维状态（`visible`、`enabled`、`disabledReason`、`toggled`），同时派发可序列化 `CommandTarget` 并等待 `onCommand` 懒激活 (verification: unit, renderer)
- AC4 — `UiPluginRegistry` 与 `PluginContributionBridge` 统一静态 Manifest 声明与运行时 `setup` 贡献，具备 `Disposable` 卸载、`execution` 等级校验、每插件贡献配额、`whenHidden` 面板回收，以及将 `agentDiffSourcePoint` 从 `Slot` 语义迁出的纯数据源注册 (verification: unit, renderer)
- AC5 — Outbound HostBridge 强制执行运行面鉴权、`.strict()` 参数校验、瞬态用户激活、操作非自有资源的用户二次确认，以及 `replaces` 护栏（仅限非事务性白名单命令、2 s 超时回退、非重入宿主原版调用、设置开关，以及对核心事务命令的强制拒绝） (verification: unit)
- AC6 — `SessionItem` 右键菜单、`MessageFooter` 菜单与 `Topic` 右键菜单全部迁移至正式 `MenuId` 与域级命令处理器，并移除 `ActionRegistry`、`actionsToCommandMenuExtraItems` 与占位 `webcontents.context` (verification: renderer)
- AC7 — `WorkspaceEnvironmentCatalogService` 按 `workspaceId` 缓存 `{ provisioners, environments }`，响应主进程 `agent.workspace.environment.changed` 与 `plugin.state.changed` 广播并在全窗口同步失效，消除按行重复探测 (verification: unit, Electron)
- AC8 — `agent.session.forkTargets` 在 `agent.session.context` 与 `agent.message.footer` 中投射 `currentDir` 与可用 `provisioners`（不可用时通过 `collapseSingle: true` 折叠），自定义参数选项打开内置 `agentWorkspaceProvisionerOptionsSlot`（含 `intent: 'fork'`、`sourceWorkingDirectory`）的 `ForkSessionDialog` 并支持进度展示与取消 (verification: renderer)
- AC9 — `AgentSessionForkOperations` 在 WAL 保护的 `AgentSessionForkResources` 下携带 `source.workingDirectory` 供给 `targetEnvironment`（崩溃恢复期保留未提交 journal 直至所属插件激活后回滚），在单一 `withWriteTx` 中原子提交 `agent_workspace_environment`、`agent_session` 与 `entityWrites`，并在取消或失败时联动 `provisioner.rollback` 清理产物 (verification: unit)
- AC10 — 双语 Spec 三件套、关联架构文档交叉链接、链接完整性与格式校验通过 `pnpm docs:check-notes`、`pnpm docs:check-pairing` 与 `pnpm docs:check` (verification: docs gate)

## Risks

- **Native OS 菜单同步构造与未预热 `workspaceId` 缓存的时序差**：macOS/Windows 原生右键菜单需在右键点击当下同步构造；若未激活工作区的 `provisioners` 尚未预热，投影进 `agent.session.forkTargets` 时应安全回退为单个 `Fork` 条目，并在点击后拉起 `ForkSessionDialog` 按需探测，避免阻塞右键弹出或异步跳变已打开菜单。
- **跨插件激活周期的崩溃恢复窗口**：`AgentSessionForkOperations.recoverOnce()` 在主进程 `onInit()` 早于插件激活时执行；保留含已供给环境的未提交 journal 至所属插件激活再 `rollback`，要求插件的 `rollback` 严格幂等且不得遗漏持久化状态清理。
- **渐进迁移期间的临时双轨状态**：在多 PR 分批迁移 `sessionItemActions`、`messageMenuBarActions` 与 `topicContextMenuActions` 期间，`ActionRegistry` 与新内核会短暂共存；需保证每个 PR 完整迁走一个菜单宿主，在阶段 3 收尾时彻底清理过渡胶水。
- **旧版闭包习惯导致不可序列化入参回流**：历史菜单处理器习惯传入回调或 JSX 节点，迁移期间必须通过 `structuredClone` 断言守住 `CommandTarget` / `args` 纯数据约束，把确认弹窗与错误提示稳固留在命令处理器层而非菜单描述符中。
