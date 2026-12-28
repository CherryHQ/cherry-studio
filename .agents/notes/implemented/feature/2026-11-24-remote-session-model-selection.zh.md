# Agent Note: 创建远程对话时选择桌面模型

Status: implemented

[English](2026-11-24-remote-session-model-selection.md) | 中文

## Problem

桌面端支持为每个交互会话单独选择模型。配对的手机能看到智能体的默认模型，但无法查询这台电脑上可选的模型，也无法在创建会话时指定模型。

## 决策

桌面端声明是否支持为新远程会话选模型。手机通过已有的智能体授权，分页读取所选智能体在这台电脑上可选的模型。由桌面端判断提供商可用性、运行时兼容性及 Cherry Cloud 访问权限，返回提供商和模型的标识与显示名称。手机从草稿输入框打开模型选择器，按提供商分组，并提供跟随智能体默认模型的选项。

用户明确选择的模型随 `agent.sessions.create` 提交。桌面端在创建时按当前目录校验，并在已有事务中随会话保存。省略模型时，会话跟随智能体默认值。手机将选择随待处理的创建命令一同记录，供重连恢复。执行时沿用[会话模型归属决策](../../archived/bug-fix/2026-11-14-agent-session-model-ownership.md)。

## Alternatives considered

导出提供商配置需要另一项授权，也会要求手机负责桌面端的筛选规则。每条消息都携带模型，会让两端对同一个会话的模型选择产生分歧。

## 验证

- AC1 — `packages/remote-protocol/src/agent/methods.ts`、`packages/remote-protocol/src/agent/resources.ts`、`src/main/services/remoteAccess/localAgentModels.ts`、`src/main/services/remoteAccess/agentQueries.ts`、`src/main/services/remoteAccess/agentHandlers.ts` 和 `src/main/services/remoteAccess/__tests__/agent.test.ts` 实现并测试 `agent.models.list` 分页、搜索和按提供商区分的模型标识。
- AC2 — `src/main/services/remoteAccess/agentQueries.ts`、`src/main/data/services/AgentSessionService.ts`、`src/main/data/services/__tests__/AgentSessionService.test.ts` 和 `src/main/services/remoteAccess/__tests__/agent.test.ts` 在 `agent.sessions.create` 时校验并持久化显式会话模型选择，不影响其他会话或定时任务。
- AC3 — `src/main/services/remoteAccess/agentQueries.ts` 和 `src/main/services/remoteAccess/__tests__/agent.test.ts` 在省略 `model` 时保持会话模型覆盖为空，并维持协议向后兼容。
- AC4 — `src/main/services/remoteAccess/localAgentModels.ts`、`src/main/services/remoteAccess/agentQueries.ts` 和 `src/main/services/remoteAccess/__tests__/agent.test.ts` 在创建时拒绝已不可用的模型并保留幂等命令语义。

## 后果

从浏览到发送期间，电脑账号或权益等变化可能影响目录可见性。桌面端需要在写入会话前校验当前选择。移动端依赖共享的协议定义，更新时需要与协议包发版协调。
