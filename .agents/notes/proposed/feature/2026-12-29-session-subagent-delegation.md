# Agent Note: Session-level cross-runtime subagent delegation

Status: proposed

English | [中文](2026-12-29-session-subagent-delegation.zh.md)

## Problem

[Local CLI delegation](../../implemented/feature/2026-11-09-local-agent-delegation.md) intentionally limited `agent_delegate` callers to built-in Cherry runtimes, restricted targets to enabled local CLIs using their global Agent defaults, and surfaced every child tool permission directly to the human user. Users running local CLI Agents (Codex, Claude Code, Cursor, or ACP presets) cannot delegate subtasks across runtimes without editing CLI config files on disk, sessions of the same Agent cannot configure distinct subagent rosters or per-member model and reasoning-effort overrides, and multi-step delegated runs pause repeatedly for routine inspectable permissions while hiding no internal delivery envelopes across session forks.

## Current behavior and evidence

- Built-in sessions discover enabled local CLIs globally in `src/main/ai/mcp/servers/agentCollaboration.ts`; local CLI runtimes (`AcpConnection`, `LocalClaudeConnection`, `CodexSessionHost`, `CursorConnection`) mount no delegation MCP tools.
- `agent_sessions` stores no per-session subagent roster or durable child-session flag, so child visibility would fail if inferred only from a nullable parent session reference after parent deletion.
- Internal session deliveries in `AgentSessionMessageService` store plain `text` parts masked only by `message.delivery`, which `AgentSessionForkService` clears on fork and SQLite FTS indexes unconditionally.
- `ToolApprovalRegistry` attributes denials only as `'user'` or system cancellation, so any parent-agent denial text routed through user-reason plumbing would trip local-LLM `localToolRefusal` clamping in `AgentSessionRuntimeService`.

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

## Proposal

1. **Session-scoped roster, durable child provenance, and hidden delivery parts**: Add `subagent_delegation`, `is_delegated_subagent` (with partial index `WHERE is_delegated_subagent = 1`), and `delegated_by_session_id` (`ON DELETE SET NULL`) in migration `0069_agent_session_subagent_delegation.sql`; persist reverse subagent replies and approval reviews as `data-subagent-delivery` parts; scrub deleted roster members and release orphaned child `environment_id` references.
2. **Session-scoped local CLI MCP bridge and single-snapshot startup**: Issue loopback HTTP `cherry-subagents` leases in `LocalAgentMcpBridgeService` from a single `resolveLocalLaunch` snapshot across ACP, Claude Code, Codex, and Cursor (excluding `sessionMcp: 'unsupported'`), compose optional prompts only when mounted, and enforce unanimous ACP auto-approval plus inner-target wrapper session grant keys.
3. **Opt-in parent-model approval arbitration and workbench UI**: Decouple `AgentSessionDeliveryService` via a delivery observer, gate parent arbitration on explicit session rosters and inspectable `<= 8,000`-char payloads with `'delegation-parent'` attribution and delivery-turn steer blocking, and ship right-pane roster configuration, inline `AgentDelegationCard` chips, and context-isolated `DelegatedSubagentChatPane`.

## Compatibility and migration

- Migration `0069_agent_session_subagent_delegation.sql` is additive (`subagent_delegation TEXT`, `is_delegated_subagent INTEGER NOT NULL DEFAULT 0`, `delegated_by_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL`, plus partial index `agent_sessions_delegated_by_idx`). Existing sessions default to `subagent_delegation = NULL` and `is_delegated_subagent = 0` with unchanged behavior.
- Built-in sessions without a configured `subagent_delegation` roster preserve existing fallback discovery of enabled local CLIs and direct-to-user child tool approvals.

## Acceptance criteria

- AC1 — `agent_sessions` persists normalized `subagent_delegation` rosters, enforces durable `is_delegated_subagent` exclusion across lists/counts/Fork/FTS via `data-subagent-delivery`, scrubs deleted roster members, and releases orphaned child `environment_id` references on parent deletion. (verification: unit)
- AC2 — Configured sessions delegate across built-in and local CLI Agents with validated model/effort overrides and workspace/worktree inheritance, while `is_delegated_subagent` sessions cannot call `agent_delegate`, `session_create`, or `session_send`. (verification: unit)
- AC3 — Interactive non-child local sessions on ACP, Claude Code, Codex, and Cursor mount a live-owner-checked `cherry-subagents` loopback MCP lease from a single launch snapshot when supported and omit subagent prompts when unmounted or `sessionMcp: 'unsupported'`. (verification: unit)
- AC4 — ACP permission checks auto-approve only `agent_list`, `delegation_cancel`, and `delegation_respond_approval` on unanimous wrapper/title/input identity and scope generic MCP wrapper session grants to inner tool targets. (verification: unit)
- AC5 — Roster-configured sessions arbitrate inspectable child permissions through the parent model within 45s and 5 consecutive waves without false `localToolRefusal` clamping or mid-delivery human steer collisions, escalating blind/oversized/unconfigured approvals to the user. (verification: unit)
- AC6 — The Agent right pane and inline chat timeline support session subagent roster configuration (including disabled-member removal and Cursor session `Auto` override), delegation status cards, and context-isolated `DelegatedSubagentChatPane` inspection. (verification: renderer)

## Risks

- **Loopback MCP lease lifecycle and shared ACP pools:** Each active local session with configured subagents holds one loopback HTTP MCP lease, and `without-mcp` shared ACP presets (such as OpenCode) cannot share processes when a subagent lease is mounted. Mitigate by evaluating the pre-share subagent snapshot before pooling and closing leases deterministically on connection disposal.
- **Unbounded or blind parent-model arbitration:** Parent-model arbitration could approve uninspected file mutations or loop indefinitely with a child session. Mitigate by gating arbitration on explicit session roster configuration, requiring diff/content bodies within 8,000 serialized characters, bounding consecutive delegation waves to 5, and escalating after 45 seconds or direct user interaction.
- **ACP permission spoofing via wrappers or titles:** A non-delegation tool or generic MCP wrapper could spoof a subagent tool title or cache a broad wrapper grant. Mitigate with fail-closed unanimity checks across `name`, `title`, and `rawInput`, plus inner-target-scoped session grant keys.
