# Agent Note: 智能体配置工具接受所有已安装技能 ID

Status: implemented

[English](2026-12-13-agent-config-skill-catalog.md) | 中文

## 问题

`src/main/ai/agents/agentConfigTool.ts` 中的 `listSkillCatalog` 只接受非内建且全局启用的技能，而智能体可以合法持有内建技能，且 `AgentService` 按 `agent_global_skill` 中的存在性校验技能 ID。任何携带内建 ID 的 `create_agent` / `update_agent` 调用都会抛出 `Unknown skill ID`，`previewAgentConfigChange` 直接退化为 `{ ok: false }`，`PermissionRequestComposer` 将允许按钮置灰，而拒绝按钮仍可用。

## 决策

`skillIds` 按全部已安装技能校验（`agentGlobalSkillService.listAll()`，不过滤 `source` / `isGlobalEnabled`），与 `AgentService.createAgentWithId` 和 `updateAgent` 的存在性校验保持一致。更新路径仍保留内建 ID 并与输入取并集。真正未知的 ID 仍沿用原有 `Unknown skill ID` 错误与不可用预览，审批门禁保持关闭。

## 考虑过的替代方案

仅按 `isGlobalEnabled` 过滤（含内建）虽然与设置选择器一致，但会与 `AgentService` 不一致，使预览与执行在全局禁用 ID 上出现分歧。仅在预览中放过校验，会让写入路径仍会拒绝的输入在卡片上可批准。

## 影响

内建技能 ID 在智能体配置审批中可批准；创建与更新保留内建技能的启用状态。未知技能 ID 仍被拒绝，错误与不可用预览保持不变。预览校验与执行校验共用 `applySettingsInput`，因此两者一致。

## 验证

- 回归 —— `pnpm vitest run --project main src/main/ai/mcp/servers/__tests__/agentConfigTools.integration.test.ts`：内建技能 ID 可创建、可预览为可用；未知技能 ID 仍被拒绝。
