# Agent Note: 智能体配置工具接受全局启用的技能 ID（含内建）

Status: implemented

[English](2026-12-13-agent-config-skill-catalog.md) | 中文

## 问题

`src/main/ai/agents/agentConfigTool.ts` 中的 `listSkillCatalog` 只接受非内建且全局启用的技能，而智能体可以合法持有内建技能，且 `AgentService` 按 `agent_global_skill` 中的存在性校验技能 ID。任何携带内建 ID 的 `create_agent` / `update_agent` 调用都会抛出 `Unknown skill ID`，`previewAgentConfigChange` 直接退化为 `{ ok: false }`，`PermissionRequestComposer` 将允许按钮置灰，而拒绝按钮仍可用。

## 决策

`skillIds` 按全部全局启用的技能校验（`agentGlobalSkillService.listAll()` 按 `isGlobalEnabled` 过滤，不过滤 `source`），与设置中的 `SkillCatalogPicker`（展示所有全局启用的技能，含内建）保持一致。更新路径仍保留内建 ID 并与输入取并集。全局禁用与真正未知的 ID 仍沿用原有 `Unknown skill ID` 错误与不可用预览，审批门禁保持关闭：智能体维度的查询与运行时能力会省略被禁用的技能，批准它们只会落下一条会话无法使用的绑定。

## 考虑过的替代方案

去掉 `isGlobalEnabled` 过滤、接受所有已安装 ID，会与选择器不一致，让预览与执行在运行时无法使用的 ID 上达成一致。仅在预览中放过校验，会让写入路径仍会拒绝的输入在卡片上可批准。点名恢复某个按智能体禁用的内建技能是有意的，与选择器一致（“已有智能体可以恢复之前禁用的内建技能”）。

## 影响

全局启用的内建技能 ID 在智能体配置审批中可批准；创建与更新保留内建技能的启用状态。全局禁用与未知技能 ID 仍被拒绝，错误与不可用预览保持不变。预览校验与执行校验共用 `applySettingsInput`，因此两者一致。

## 验证

- 回归 —— `pnpm vitest run --project main src/main/ai/mcp/servers/__tests__/agentConfigTools.integration.test.ts`：全局启用的内建技能 ID 可创建、可预览为可用；全局禁用与未知技能 ID 仍被拒绝，预览不可用；按智能体禁用的内建技能在 `skillIds` 中点名时可预览为可用，且其存储的 `agent_skill` 行翻转为启用（通过 `listJoinByAgent` 断言，而非默认启用的投影）。
