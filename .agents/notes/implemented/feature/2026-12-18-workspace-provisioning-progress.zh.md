# Agent Note: 在消息列表展示首轮工作环境创建进度

Status: implemented

[English](2026-12-18-workspace-provisioning-progress.md) | 中文

## 问题

当前输入框要等工作环境创建完成才显示首条消息。大型仓库检出耗时较长，用户无法判断发送是否生效。失败后进度消失，短暂提示也没有恢复入口。

## 决策

每个会话一次只接收一条待发送消息。点击发送时固定消息内容、附件、上下文和目标会话，立即展示用户消息及下方默认折叠的宿主活动行。输入框允许编辑新草稿。正式交接前保留可恢复的原消息，真实消息出现时替换预览。成功记录只保存在会话内存中，不进入模型历史或消息分支。

宿主负责布局、提交、取消和环境绑定。插件通过已有翻译命名空间提供文案，按顺序上报阶段。同一阶段重复上报时更新进度，收到新阶段后才推进。计数有效时圆环显示实际比例，否则旋转。展开后可显示脱敏、限长的诊断信息。文案缺失或插件不可用时使用宿主通用文案。

绑定成功后才派发消息。用户明确选择原工作区时，宿主核实目录后才能继续。请求取消后等待最终结果。插件清理创建中产生的部分资源，绑定失败时宿主调用插件回滚。清理失败要告知用户。取消后迟到的成功结果不得触发发送。运行时错误沿用原有重发流程。

## 考虑过的替代方案

仅在输入框显示进度会隐藏已接收的消息。插件自行渲染卡片会在卸载后丢失恢复入口。持久化虚构的助手消息会污染对话历史。

## 影响

迟到的事件可能影响新任务。按会话和操作 ID 校验并丢弃过期回调。插件可能缺少计数或清理失败，界面应表达不确定性并提示残留资源，避免泄露原始命令输出。

## 验证

- AC1 — `src/renderer/services/AgentWorkspaceProvisioningService.ts`、`src/renderer/pages/agents/AgentChat.tsx`、`src/renderer/pages/agents/components/WorkspaceProvisioningCard.tsx`、`src/renderer/pages/agents/components/__tests__/WorkspaceProvisioningCard.test.tsx` 与 `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` 验证了延迟创建时立即显示用户消息与折叠圆环、展开查看步骤、输入框可编辑且阻止重复提交。
- AC2 — `plugins/vcs/src/server/worktreeProvisioner.ts`、`plugins/vcs/src/server/__tests__/worktreeProvisioner.test.ts`、`src/main/ai/agents/WorkspaceEnvironmentService.ts`、`src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts`、`src/renderer/pages/agents/components/__tests__/AgentSessionMessages.test.tsx` 与 `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` 验证了本地化阶段、有无计数的进度圆环、成功收起及切换会话后仍在绑定目录仅发送一次。
- AC3 — `src/renderer/pages/agents/components/WorkspaceProvisioningCard.tsx`、`src/renderer/pages/agents/components/__tests__/WorkspaceProvisioningCard.test.tsx` 与 `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` 验证了失败或插件卸载后自动展开错误、原地重试、显式选择原工作区、保留附件且禁止静默回退。
- AC4 — `src/renderer/services/AgentWorkspaceProvisioningService.ts`、`src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` 与 `src/renderer/pages/agents/__tests__/AgentChatSettingsPanel.test.tsx` 验证了取消与成功竞态、清理回滚、阻止误发、恢复原消息不覆盖新草稿及重启不自动发送。
- AC5 — `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` 与 `src/renderer/pages/agents/components/__tests__/AgentSessionMessages.test.tsx` 验证了绑定后运行时重发不重复创建环境，且活动记录不进入模型输入。
