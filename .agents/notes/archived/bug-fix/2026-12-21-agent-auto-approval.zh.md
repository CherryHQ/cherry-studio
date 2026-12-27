# Agent Note: 无人值守时允许 Agent 完成常规操作

Status: implemented

[English](2026-12-21-agent-auto-approval.md) | 中文

## Problem

渠道用户上传的附件可能保存在工作区之外。Pi Durable 的 Auto 模式读取附件时要求审批，无人应答时调用就会失败。普通 Shell 读取命令中的主目录路径和内置图片生成工具也会触发审批。会话工具还会阻止查询公开的 Agent 信息和管理当前会话自己的委派。

## Decision

Pi Durable 的 Auto 模式允许原生工具读取工作目录之外的文件，也允许使用内置图片生成工具。共享命令检查仅在整条命令只读且只有主目录路径触发审批时免除审批。活跃的无人值守轮次可以列出 Agent、查看当前会话的投递记录和取消本会话发起的委派。只读事件不能取消任务。

## Alternatives considered

仅授权当前轮次的附件仍会阻止后续轮次读取。开启完全访问也会取消其他审批要求。普遍允许无人值守委派会让接收方继续向其他会话发起委派。

## Consequences

Auto 可以读取进程有权访问的其他文件，包括私人文档。生成图片可能产生未经逐次确认的服务商费用。写入范围、SQLite 保护和新委派对交互轮次的要求仍然生效。

## Verification

- Regression — `toolDecision.test.ts`、`checkCommand.test.ts`、`piApprovalFacts.test.ts` 和 `cherryAutonomyTools.test.ts` 的回归测试覆盖了有人应答和无人值守两种情况。`AgentDelegationService.test.ts` 验证其他会话不能取消发起方的请求。
