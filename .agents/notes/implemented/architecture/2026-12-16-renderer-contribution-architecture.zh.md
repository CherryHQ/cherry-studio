# Agent Note: 统一渲染层 Contribution 内核、包边界与会话 Fork 目标编排

Status: implemented

[English](2026-12-16-renderer-contribution-architecture.md) | 中文

## Problem

会话、话题和消息操作依赖组件闭包，插件难以声明这些操作或跨进程调用它们。Fork 默认继承来源环境。让每个提供方各自增加入口会重复判断执行条件，崩溃恢复也无法覆盖外部资源。

## Decision

[命令服务](../../../../src/renderer/services/command/)负责命令分发、菜单投影和上下文键订阅。协议传递可序列化的目标。视图在挂载期间注册处理器，菜单打开时叠加当前行的上下文，执行时宿主重新核对视图。原生菜单和 Cherry 菜单共享可见性、可用性、禁用原因和勾选状态。

[插件桥接层](../../../../src/renderer/services/plugins/pluginContributionBridge.ts)将校验后的清单和运行时贡献接入命令服务。SDK 用扩展点承载数据源，用插槽承载视图。插件层负责执行模式、配额、激活、释放和出站权限。替换钩子只适用于白名单命令，不能接管事务。

工作区目录在窗口内共享能力查询，收到主进程广播时刷新。两个 Fork 入口共用这份目录。[宿主](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts)记录资源创建日志，在一次写事务中发布环境和会话数据，失败时执行补偿。恢复期间若提供方尚未就绪，宿主保留待清理记录。

## Alternatives considered

- **在核心 SDK 与桥接路由维护封闭 `ContributionKind` 联合枚举（`'slot' | 'panel' | 'previewer' | 'status-item'`）**：否决，因为内核对这些形态执行完全一致的存储、配额与卸载逻辑，这只是把业务位置硬编码成中心化 `switch`，违背开闭原则且无法通过“第二插件测试”。
- **允许隔离插件直接往右键/消息菜单注入 `Fork in Worktree` 动作，或在 `session.fork.before` hook 创建 worktree**：否决，插件既拿不到宿主 Fork 资格与 checkpoint 状态，又会在多个隔离插件并存时造成入口分裂、破坏 Native OS 菜单一致性并脱离宿主 WAL、单事务与联合回滚。
- **通过 `extraItems` 长期把 `ActionRegistry` 外挂在 `CommandContextMenu` 上**：否决，30 余个闭包的胖 `TContext` 无法在跨窗口、声明式插件与 `onCommand` 懒激活体系下安全演化。
- **像 Orca 那样在宿主核心硬编码 Git worktree 创建，而不是保留 VCS 无关的 `AgentWorkspaceProvisioner`**：否决，这会把核心宿主表结构与 Fork 事务绑死在 Git 上，阻碍 `jj`、写时复制克隆或容器环境扩展。
- **在 [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx) 中维持整张 `Map` 级别的 React Context 广播**：否决，一旦接入列表级 `session.*` 与插件上下文键会再次引发订阅风暴和无谓重渲染。

## Consequences

菜单贡献必须随视图或插件释放。提供方负责回滚外部资源，宿主负责记录并重试清理。

## Verification

- AC1 — `dependencies.test.ts + plugin-isolation-boundary.test.ts`: 包边界与 lint 测试拒绝内核依赖具体插件。
- AC2 — `contributions.test.ts`: 无关键不会触发通知，行级上下文仅在本地生效。
- AC3 — `contributions.test.ts + nativePopupMenu.test.ts`: 验证菜单状态、单项折叠和命令分发。
- AC4 — `pluginContributionBridge.test.ts`: 通过校验的声明按需激活，卸载时释放贡献。
- AC5 — `pluginContributionBridge.test.ts`: 宿主调用需要授权，事务命令拒绝替换。
- AC6 — `Sessions.test.tsx + Topics.test.tsx + messageMenuBarActions.test.tsx`: 会话、话题和页脚操作分发到预期目标。
- AC7 — `workspaceEnvironmentCatalog.test.ts + Electron`: 两个窗口各有 20 个订阅者，每个窗口首次只发出一组请求，每次广播后刷新。
- AC8 — `ForkSessionDialog.test.tsx + Electron`: 测试目录提供五个选项，选择环境后取消不会创建分支会话。
- AC9 — `fork/__tests__/publication.test.ts`: 数据库测试覆盖原子提交、回滚和日志恢复。
- AC10 — `pnpm docs:check`: 链接与配对检查覆盖双语记录及相关引用。
