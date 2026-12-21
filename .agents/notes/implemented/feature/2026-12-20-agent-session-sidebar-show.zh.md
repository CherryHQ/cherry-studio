# Agent Note: 智能体会话侧边栏「显示」菜单与插件徽标槽位

Status: implemented

[English](2026-12-20-agent-session-sidebar-show.md) | 中文

## Problem

智能体会话侧边栏此前仅提供「分组方式」与「排序方式」控制，行内元信息为硬编码：智能体头像仅在按项目分组时出现在左侧槽位（容易与项目文件夹图标混淆），而时间、项目、模型、Worktree 和 PR 状态无法在侧边栏按需开关。插件 SDK 中虽然已声明 `agent.session.sidebarBadge` 槽位，但宿主侧尚未挂载，也缺少面向「显示」菜单的元信息。

## Decision

在 `ConversationListOptionsMenu` 中新增可复用的 `showMenu` 属性，并在 `SessionListOptionsMenu` 中接入**显示（Show）**子菜单，由全局偏好 `agent.session.show`（`AgentSessionShowConfig`：`agentAvatar`、`time`、`project`、`model` 与 `slots: Record<string, boolean>`）持久化。

1. **全局偏好与分组自动抑制**：所有分组模式共享同一份全局配置。当前分组维度已在分组头表达，因此渲染时自动抑制对应字段（按时间分组时隐藏 `time`，按项目分组时隐藏 `project`，按智能体分组或右侧面板存在单智能体筛选时隐藏 `agentAvatar`）；菜单中仍允许切换以保留全局偏好，并标注安静的「当前分组」提示。`model` 与插件槽位不受分组方式抑制。
2. **智能体头像右置与按需双行布局**：将智能体头像移至第一行右侧，使左侧槽位仅保留层级缩进与渠道图标。当任一第二行内置字段（`project`、`time`、`model`）或已启用的插件徽标生效时，在标题下方对齐展示紧凑元信息行，并将 `ResourceListVirtual` 切换为动态测高模式（行高估算函数变化时触发重新测量）。当元信息行为空时通过 CSS `:empty` 折叠回单行高度。
3. **领域中立的插件徽标槽位**：在 `@cherrystudio/protocol` 的 `AgentSessionScope` 上新增可选 `environment` 字段（`id`、`name`、`path`、`pluginId`、`provisionerId`，系统工作区与已释放环境不下发）。在 `@cherrystudio/plugin-sdk/ui/agent` 中为 `agentSessionSidebarBadgeSlot` 扩展 `labelKey`、`icon`、`svgIcon` 和 `defaultVisible`（默认 `false`）。通过 `AgentSessionSidebarBadgeSlots` 渲染已启用贡献，并保持按插件隔离的错误边界与作用域。
4. **内置插件贡献**：
   - `builtin.vcs` 注册 `worktree`，在会话运行于 `builtin.vcs` / `worktree` 环境时直接展示 `scope.environment.name`（无额外 RPC）。
   - `builtin.github` 注册 `pr-status`，基于分支自动检测（`workspace.status`）与已有 `pr_agent_sessions` 关联记录展示主 PR 状态图标、`#number`、可选 CI 检查圆点及 `+N` 溢出数量，并使用并发上限为 2、可取消的调度队列及 30 秒不可用退避。本次不包含手动关联 PR 交互。

每次切换显示项都使用函数式更新。若只在菜单内维护一份副本，其他订阅者仍会读到旧值。渲染进程偏好服务立即发布每次变更，并按键合并待写请求。最后一次保存失败时恢复最近确认的值，包括其他窗口的变更。

## Alternatives considered

- **按分组模式分别存储显示开关**：已否决。用户通常期望开启模型或 Worktree 等字段后在切换分组时保持可见；通过自动抑制避免重复展示即可，无需反复配置。
- **保留智能体头像在左侧槽位**：已否决。按项目分组时头像易与项目文件夹图标视觉混淆。
- **本次同步实现手动关联 PR 弹窗**：按范围决策延后；当前 PR 状态徽标直接覆盖分支自动检测与已有 PR Inbox 关联会话。
- **在宿主核心硬编码 Worktree 与 PR 开关**：已否决。两项能力归属各自内置插件，应统一通过 `agentSessionSidebarBadgeSlot` 扩展。

## Consequences

- `agent.session.show` 默认值为 `{ agentAvatar: true, time: false, project: false, model: false, slots: {} }`，默认保持紧凑单行，仅在非按智能体分组时在右侧显示智能体头像。
- 聊天话题列表暂未接入「显示」子菜单，但 `ConversationListOptionsMenu` 已预留 `showMenu` 接口便于后续复用。
- 在单行与双行布局间切换时，普通与可拖拽虚拟列表都会重新测量行高。
- 禁用 `builtin.vcs` 或 `builtin.github` 会自动移除其「显示」菜单项和侧边栏徽标，不影响宿主及其他插件。

## Verification

- AC1 — `sessionShowHelpers.test.ts` 覆盖偏好归一化、分组抑制（`time`、`workdir`、`agent`、`hasAgentFilter`）、插件槽位默认值与覆盖以及模型标签解析。
- AC2 — `ConversationListOptionsMenu.test.tsx` 验证内置与插件分区、连续勾选不关闭子菜单及分组提示显示。
- AC3 — `SessionItem.test.tsx` 与 `Sessions.test.tsx` 验证右侧智能体头像（含与渠道图标共存）、分组抑制及第二行元信息渲染（系统工作区隐藏项目）。
- AC4 — `PluginHostIntegration.test.tsx` 与 `packages/plugin-sdk/tests/boundary/dependencies.test.ts` 验证插件槽位注册、错误隔离及领域中立边界。
- AC5 — `VcsWorktreeSidebarBadge.test.tsx` 与 `GitHubPrSidebarBadge.test.tsx` 验证 Worktree 徽标、工作区 PR 检测、`pr_agent_sessions` 关联、溢出计数及清缓存重置。
- AC6 — `SessionListOptionsMenu.test.tsx` 验证连续切换三项时立即显示且只保存两次。`PreferenceService.test.ts` 覆盖发送窗口回广播、外部变更与回滚。
