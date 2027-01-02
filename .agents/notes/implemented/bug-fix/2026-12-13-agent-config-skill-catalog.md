# Agent Note: Agent config tools accept globally-enabled skill ids including builtins

Status: implemented

English | [中文](2026-12-13-agent-config-skill-catalog.zh.md)

## Problem

`listSkillCatalog` in `src/main/ai/agents/agentConfigTool.ts` accepted only non-builtin, globally-enabled skills, while an Agent can legitimately carry builtin skills and `AgentService` validates skill ids by existence in `agent_global_skill`. Any `create_agent` / `update_agent` payload carrying a builtin id threw `Unknown skill ID`, `previewAgentConfigChange` collapsed to `{ ok: false }`, and `PermissionRequestComposer` disabled Allow while Deny stayed enabled.

## Decision

Validate `skillIds` against every globally-enabled skill (`agentGlobalSkillService.listAll()` filtered on `isGlobalEnabled`, with no `source` filter), matching the settings `SkillCatalogPicker` which shows every globally-enabled skill including builtins. The update path still preserves builtin ids and unions them with the input. Globally-disabled and truly unknown ids keep the existing `Unknown skill ID` error and `{ ok: false }` preview so the approval gate stays closed: agent-scoped queries and runtime capabilities omit disabled skills, so approving them would persist a binding sessions cannot use.

## Alternatives considered

Accepting every installed id without the `isGlobalEnabled` filter would diverge from the picker and let preview and execution agree on ids the runtime cannot use. Suppressing the validation in preview only would make the card approvable for input the write path still rejects. Restoring a per-agent-disabled builtin by naming its id is intentional and matches the picker ("An existing Agent can restore a previously disabled builtin").

## Consequences

Globally-enabled builtin skill ids are approvable in Agent config approvals; create and update keep builtin enablement. Globally-disabled and unknown skill ids remain rejected with the same error and an unusable preview. Preview validation and execution validation agree because they share `applySettingsInput`.

## Verification

- Regression — `pnpm vitest run --project main src/main/ai/mcp/servers/__tests__/agentConfigTools.integration.test.ts`: globally-enabled builtin skill ids create and preview as usable; globally-disabled and unknown skill ids still reject with an unusable preview; a builtin disabled for one Agent previews as usable when named in `skillIds` and its stored `agent_skill` row flips to enabled (asserted via `listJoinByAgent`, not the default-on projection).
