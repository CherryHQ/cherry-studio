# Agent Note: Agent config tools accept every installed skill id

Status: implemented

English | [中文](2026-12-13-agent-config-skill-catalog.zh.md)

## Problem

`listSkillCatalog` in `src/main/ai/agents/agentConfigTool.ts` accepted only non-builtin, globally-enabled skills, while an Agent can legitimately carry builtin skills and `AgentService` validates skill ids by existence in `agent_global_skill`. Any `create_agent` / `update_agent` payload carrying a builtin id threw `Unknown skill ID`, `previewAgentConfigChange` collapsed to `{ ok: false }`, and `PermissionRequestComposer` disabled Allow while Deny stayed enabled.

## Decision

Validate `skillIds` against every installed skill (`agentGlobalSkillService.listAll()` with no `source` / `isGlobalEnabled` filter), matching `AgentService.createAgentWithId` and `updateAgent` existence checks. The update path still preserves builtin ids and unions them with the input. Truly unknown ids keep the existing `Unknown skill ID` error and `{ ok: false }` preview so the approval gate stays closed.

## Alternatives considered

Filtering only on `isGlobalEnabled` (builtins included) would match the settings picker but diverge from `AgentService`, letting preview and execution disagree on globally-disabled ids. Suppressing the validation in preview only would make the card approvable for input the write path still rejects.

## Consequences

Builtin skill ids are approvable in Agent config approvals; create and update keep builtin enablement. Unknown skill ids remain rejected with the same error and an unusable preview. Preview validation and execution validation agree because they share `applySettingsInput`.

## Verification

- Regression — `pnpm vitest run --project main src/main/ai/mcp/servers/__tests__/agentConfigTools.integration.test.ts`: builtin skill ids create and preview as usable; unknown skill ids still reject.
