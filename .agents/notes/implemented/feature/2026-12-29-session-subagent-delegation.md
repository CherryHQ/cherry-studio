# Agent Note: Session-level cross-runtime subagent delegation

Status: implemented

English | [中文](2026-12-29-session-subagent-delegation.zh.md)

## Problem

[Local CLI delegation](2026-11-09-local-agent-delegation.md) intentionally limited `agent_delegate` callers to built-in Cherry runtimes, restricted targets to enabled local CLIs using their global Agent defaults, and surfaced every child tool permission directly to the human user. Users running local CLI Agents (Codex, Claude Code, Cursor, or ACP presets) could not delegate subtasks across runtimes without editing CLI config files on disk, sessions of the same Agent could not configure distinct subagent rosters or per-member model and reasoning-effort overrides, and multi-step delegated runs paused repeatedly for routine inspectable permissions while hiding no internal delivery envelopes across session forks.

## Current behavior and evidence

- Prior to this feature, `src/main/ai/mcp/servers/agentCollaboration.ts` exposed `agent_delegate` only inside built-in Cherry runtimes, and local CLI runtimes (`AcpConnection`, `LocalClaudeConnection`, `CodexSessionHost`, `CursorConnection`) mounted no delegation MCP tools.
- `agent_sessions` previously lacked a per-session subagent roster and durable child-session boolean flag, and `AgentSessionMessageService` stored internal deliveries as plain `text` parts masked only by `message.delivery` (which `AgentSessionForkService` cleared on fork and SQLite FTS indexed unconditionally).
- `ToolApprovalRegistry` previously attributed denials only as `'user'` or system cancellation, which caused parent-agent denials to trip local-LLM `localToolRefusal` clamping in `AgentSessionRuntimeService`.

## Bounded context and domain model

- **Origin Session & Subagent Roster (`AgentSubagentDelegation`)**: A top-level interactive `agent_sessions` row optionally holding an ordered member list (`agentId`, optional built-in `model` / `reasoningEffort` or `localModel` override) and optional `defaultAgentId`.
- **Delegated Child Session (`is_delegated_subagent = 1`)**: A hidden one-hop `agent_sessions` row linked via nullable `delegated_by_session_id` (`ON DELETE SET NULL`) that inherits the origin session's workspace or Git worktree (`environment_id`).
- **Session-Scoped Subagent MCP Lease (`cherry-subagents`)**: An ephemeral loopback HTTP MCP endpoint bound to one live origin session and connection lifetime, exposing `agent_list`, `agent_delegate`, `delegation_cancel`, and `delegation_respond_approval`.
- **Hidden Subagent Delivery Part (`data-subagent-delivery`)**: A non-rendered, non-FTS-indexed `DataUIPart` (`kind: 'reply' | 'approval-review'`) persisted on the origin session timeline so the parent model receives child outputs and approval reviews without leaking internal envelopes to UI timelines or forked sessions.
- **Parent Approval Arbitration**: An opt-in bounded review state (`45s` timeout, `<= 5` consecutive delegation waves per human turn, `<= 8,000` serialized characters with inspectable diff/body) active only when the origin session explicitly configures a `subagentDelegation` roster.

## Ownership and boundaries

- `@shared/ai/agentSubagentDelegation` owns roster normalization, self-delegation filtering, and override equality.
- `AgentSessionService`, `AgentSessionMessageService`, and `AgentWorkspaceEnvironmentService` (`src/main/data/services/`) own SQLite persistence, deleted-Agent/Model roster scrubbing, hidden `data-subagent-delivery` storage, FTS exclusion, and orphaned child worktree release.
- `AgentDelegationService` (`src/main/ai/agentSession/`) owns child dispatch, lifecycle cancellation/draining, and parent approval arbitration, observing `AgentSessionDeliveryService` via a one-way delivery observer so delivery scheduling never imports delegation business logic.
- `LocalAgentMcpBridgeService` and `localAgentSubagentBridge.ts` (`src/main/ai/mcp/`) own loopback MCP lease issuance, live session-owner checks, and single-snapshot prompt composition across ACP, Claude Code, Codex, and Cursor drivers.
- `acpPermissionPolicy.ts` and `ToolApprovalRegistry` own fail-closed ACP subagent auto-approval, inner-target-scoped wrapper grants, and `'delegation-parent'` denial attribution.
- `AgentRightPane`, `SubagentDelegationSection`, `AgentDelegationCard`, and `DelegatedSubagentChatPane` (`src/renderer/`) own roster configuration UI, inline delegation chips, and context-isolated child conversation inspection.

## Invariants

- **One-hop non-recursion**: Any session with `is_delegated_subagent = 1` is permanently excluded from user session lists, Agent session counts, FTS search, subagent MCP lease mounting, and calls to `agent_delegate`, `session_create`, or `session_send`, even after its origin session is deleted.
- **Single-snapshot CLI startup**: A local CLI connection resolves `subagentRoster` once per launch (`resolveLocalLaunch`), injects subagent instructions if and only if the `cherry-subagents` lease is mounted, and isolates `without-mcp` shared ACP pools whenever a subagent lease is present.
- **Fail-closed permission identity**: ACP auto-approval applies only to `agent_list`, `delegation_cancel`, and `delegation_respond_approval` when wire `name`, `title`, preset `automationName`, and generic wrapper `rawInput` agree unanimously; `agent_delegate` is never auto-approved on the ACP permission gate.
- **Opt-in inspectable arbitration**: Parent-model approval arbitration runs only for roster-configured origin sessions on non-`application`, non-config, non-question tool requests carrying inspectable diff/content payloads within `8,000` serialized characters, attributing denials as `'delegation-parent'` without triggering human `localToolRefusal` clamping or permitting mid-delivery human composer steering.

## Lifecycle, failure, and recovery

- Disposing or rebuilding a local runtime connection closes its `cherry-subagents` loopback lease immediately; stale tool calls against a trashed, deleted, or mismatched origin session fail closed via live session-owner verification.
- If a parent approval review fails to dispatch, loses a claim race, exceeds `45s`, hits the `5`-wave ceiling, returns `"ask_user"`, or is preempted by a direct human approval in `DelegatedSubagentChatPane`, `AgentDelegationService` retracts the pending parent review and escalates or settles the child tool request atomically once.
- App pause/shutdown (`AgentLifecycleService`) pauses and drains `AgentDelegationService` alongside delivery turns; trashing, restoring, or permanently deleting an Agent or origin session archives/restores child `system` workspaces and clears orphaned child `environment_id` bindings.

## Falsifiable assumptions and revisit conditions

- Assumes one-hop delegation (`parent -> child`) covers cross-runtime specialist workflows without needing multi-hop trees; revisit only if real workflows demonstrate a bounded multi-hop requirement with cycle-proof cost and UI representation.
- Assumes a `45s` review window and `8,000`-character serialized payload ceiling cover routine file edits and commands; revisit if large multi-file patches frequently fall back to human escalation and require structured diff chunking.
- Assumes OpenClaw and Pi ACP presets lack per-session HTTP MCP injection (`sessionMcp: 'unsupported'`); revisit when upstream CLIs ship per-session MCP transport flags.

## Alternatives considered

- Store subagent rosters on `agents` globally instead of `agent_sessions`: prevents two sessions of the same Agent from using different specialist rosters or model overrides and couples temporary project delegation to global Agent settings.
- Write `cherry-subagents` entries into user CLI config files (`~/.codex/config.toml`, `~/.claude.json`, ACP YAML): mutates user-owned disk files, leaks dead loopback URLs after crash, and races across concurrent sessions.
- Keep reverse subagent envelopes as plain `text` parts hidden only by `message.delivery`: leaks raw subagent prompts and envelopes into FTS search and into forked conversations where `delivery` metadata is cleared.
- Route child approvals to parent arbitration for all sessions or without full diff inspection: surprises unconfigured one-off `agent_delegate` callers and risks blind parent approvals on truncated or diff-less file edits.

## Decision

1. **Session-scoped roster, durable child provenance, and hidden delivery parts**: Persist `subagent_delegation`, `is_delegated_subagent` (with partial index `WHERE is_delegated_subagent = 1`), and `delegated_by_session_id` (`ON DELETE SET NULL`) in migration `0069_agent_session_subagent_delegation.sql`; store reverse subagent replies and approval reviews as `data-subagent-delivery` parts; scrub deleted roster members and release orphaned child `environment_id` references.
2. **Session-scoped local CLI MCP bridge and single-snapshot startup**: Issue loopback HTTP `cherry-subagents` leases in `LocalAgentMcpBridgeService` from a single `resolveLocalLaunch` snapshot across ACP, Claude Code, Codex, and Cursor (excluding `sessionMcp: 'unsupported'`), compose optional prompts only when mounted, and enforce unanimous ACP auto-approval plus inner-target wrapper session grant keys.
3. **Opt-in parent-model approval arbitration and workbench UI**: Decouple `AgentSessionDeliveryService` via a delivery observer, gate parent arbitration on explicit session rosters and inspectable `<= 8,000`-char payloads with `'delegation-parent'` attribution and delivery-turn steer blocking, and expose right-pane roster configuration, inline `AgentDelegationCard` chips, and context-isolated `DelegatedSubagentChatPane`.

## Compatibility and migration

- Migration `0069_agent_session_subagent_delegation.sql` is additive (`subagent_delegation TEXT`, `is_delegated_subagent INTEGER NOT NULL DEFAULT 0`, `delegated_by_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL`, plus partial index `agent_sessions_delegated_by_idx`). Existing sessions default to `subagent_delegation = NULL` and `is_delegated_subagent = 0` with unchanged behavior.
- Built-in sessions without a configured `subagent_delegation` roster preserve existing fallback discovery of enabled local CLIs and direct-to-user child tool approvals.

## Consequences

Each active local session with configured subagents holds one loopback HTTP MCP lease for the lifetime of its runtime connection, and `without-mcp` shared ACP presets (such as OpenCode) isolate processes whenever a subagent lease is mounted. Parent-model arbitration can consume an extra parent turn when a child requests inspectable permissions, bounded by the 45-second escalation timer, immediate retraction on direct user response, and the 5-round consecutive delegation ceiling.

## Verification

- AC1 — `pnpm test:shared src/shared/ai/__tests__/agentSubagentDelegation.test.ts` and `pnpm test:main src/main/data/services/__tests__/AgentSessionService.test.ts`: verify `subagent_delegation` normalization, `0069_agent_session_subagent_delegation.sql` partial-index schema behavior, `data-subagent-delivery` Fork/FTS/turn-count isolation, deleted-member scrubbing, and orphaned child worktree `environmentId` release.
- AC2 — `pnpm test:main src/main/ai/agentSession/__tests__/AgentDelegationService.test.ts src/main/ai/mcp/servers/__tests__/cherryAgentDelegate.integration.test.ts`: verify configured roster resolution (local and built-in Agents), model/effort override validation, workspace and worktree inheritance, and one-hop `is_delegated_subagent` recursion blocks across `agent_delegate`, `session_create`, and `session_send`.
- AC3 — `pnpm test:main src/main/ai/mcp/__tests__/localAgentSubagentBridge.test.ts src/main/ai/runtime/cursor/__tests__/CursorConnection.test.ts src/main/ai/runtime/claudeCode/__tests__/ClaudeConnection.test.ts` and `pnpm --filter @cherrystudio/agent-runtime-codex test`: verify session-scoped `cherry-subagents` loopback MCP lease mounting, live session-owner checks, `composeOptionalSystemPrompt`, and `sessionMcp: 'unsupported'` exclusion across ACP, Claude Code, Codex, and Cursor.
- AC4 — `pnpm test:main src/main/ai/runtime/acp/__tests__/acpPermissionPolicy.test.ts`: verify fail-closed ACP auto-approval across `name`/`title`/`rawInput` wrappers (`call_mcp_tool`, `DeferExecuteTool`, Maki titles) and inner-target-scoped session permission grant keys.
- AC5 — `pnpm test:main src/main/ai/agentSession/__tests__/AgentDelegationService.test.ts src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: verify roster-gated parent approval arbitration, inspectable diff enforcement, 45s timeout and direct-user retraction via delivery observer, `'delegation-parent'` refusal attribution, and human-steer blocking during automatic delivery turns.
- AC6 — `pnpm test:renderer src/renderer/hooks/agent/__tests__/useLocalAgentModelSelection.test.ts src/renderer/pages/agents/__tests__/DelegatedSubagentChatPane.test.tsx src/renderer/pages/agents/components/AgentRightPane/__tests__/SubagentDelegationSection.test.tsx src/renderer/components/chat/messages/tools/agent/__tests__/AgentDelegationCard.test.tsx`: verify subagent roster UI (including disabled member removal and Cursor session `Auto` override), inline delegation status card, and right-pane `DelegatedSubagentChatPane` isolation.
