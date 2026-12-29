# Agent Note: Unify local CLI delegation with Agent Services

Status: implemented

English | [中文](2026-11-09-local-agent-delegation.zh.md)

## Problem

[PR #21221](https://github.com/CherryHQ/cherry-studio/pull/21221) adds persistent local Agent conversations, but three Code Mate skills still launch independent headless CLI commands. The skills select executables from the shell, refer to the retired Code Mate configuration UI, and are automatically installed when a binary is available regardless of the local Agent's enable switch. Removing them before an equivalent delegation path exists would lose project-scoped task execution.

Source inspection at PR head `909ce14a6882b9ff6fe98ecfa12cc6b635bf3e7d` establishes the following boundaries. This is code evidence, not a completed real-CLI acceptance run.

| Existing mechanism | Reusable capability | Missing contract |
| --- | --- | --- |
| `cherryAutonomyTools.ts`: `agent_list`, `session_create`, `session_send` | Immutable Agent/session identities; live caller approval; asynchronous completion requests | Discovery does not filter disabled local Agents; creation has no explicit project override |
| `AgentSessionDeliveryService` and message persistence | FIFO admission, durable request/result correlation, terminal reporting, recovery | Delivery runs headlessly; it does not own delegated-task controls or parent approval routing |
| Local runtime from #21221 | Configured executable, model, credentials, streaming tools, protocol approvals and cancellation | No complete host-owned delegation relationship is exposed to the originating conversation |
| `SkillService.uninstallBuiltinSkill` | Namespace/source ownership checks protect user skills | CodeCliService still automatically reinstalls the three legacy skills |

The existing [cross-Agent workspace decision](../../archived/bug-fix/2026-10-20-cross-agent-session-workspace.md) deliberately preserves the target Agent's last workspace. It remains correct for ordinary session creation. A coding task for an explicitly selected project needs a distinct, explicit workspace binding rather than silently changing this default.

The [subagent control design](../../implemented/architecture/2026-10-18-agent-runtime-subagent-control.md) assigns host-created cross-runtime work to host orchestration. Native child relationships and ordinary cross-session messages must not be reclassified as host-owned delegations.

## Decision

### Public behavior and scope

Use Agent Services as the single configuration owner. Direct chat and delegated work resolve the same enabled Agent, configured executable, native model and environment. Listing a driver must not imply that its binary, credentials or model are ready. Discovery exposes only enabled local targets and reports configuration/readiness honestly; admission rechecks enablement and driver validation before starting work.

Add one explicit `agent_delegate` entry to the Cherry tool surface, backed by one shared main-process roster and dispatch owner. Built-in Cherry runtimes expose it on `workspace` MCP; interactive local Agent sessions that opt into session-level `subagent_delegation` mount a session-scoped loopback `cherry-subagents` MCP bridge (`agent_list`, `agent_delegate`, `delegation_cancel`, `delegation_respond_approval`) for Codex, Claude Code, Cursor, and ACP presets whose `sessionMcp` is not `'unsupported'`, without modifying global user CLI configuration files on disk. `agent_delegate` accepts an optional target Agent ID (falling back to the session's configured default or sole enabled subagent), task text, optional task title, and an optional explicit user workspace ID. It creates a dedicated hidden subagent conversation (`is_delegated_subagent = 1` with nullable provenance `delegated_by_session_id`), returns a durable request ID and session ID immediately, and delivers one terminal result asynchronously. By default it inherits the caller's workspace and active worktree `environmentId`; when there is no user project, it provisions a fresh managed `system` workspace. Missing or deleted project selections are rejected rather than falling back to the target's last project.

Ordinary `session_create` and `session_send` retain their documented directory and headless behavior. Delegation is opt-in and bounded to one hop: `is_delegated_subagent` blocks recursive delegation, prevents mounting `cherry-subagents` in child sessions, and keeps child sessions hidden from sidebar lists, latest-session restore, and cross-session search even after the origin session is permanently deleted. Presets declaring `sessionMcp: 'unsupported'` neither mount the session MCP bridge nor receive subagent delegation prompt instructions.

### Ownership, approvals and progress

A lifecycle-managed host delegation owner orchestrates creation, cancellation, parent presentation and recovery. Reuse runtime dispatch, native connections, message persistence and existing result correlation. Keep `AgentSessionDeliveryService` responsible for delivery rather than making it the owner of native subagents. Reuse the persisted delivery request ID, sender/source-message identity, receiver session and turn reference. Add only the typed delegation discriminator and control metadata that existing records cannot express; do not introduce a parallel task table or execution engine. Any required SQL schema change uses an appended migration and populated-database tests.

The originating conversation renders a compact `AgentDelegationCard` showing target identity, active model, live progress, and an entry into the right-pane `DelegatedSubagentChatPane`, while raw subagent completion and approval-review envelopes stay hidden from the main timeline so the parent Agent synthesizes key outcomes directly. Eligible target tool approvals route to the active parent conversation for `delegation_respond_approval` arbitration first and escalate to user UI controls after timeout, explicit `ask_user`, or parent settlement; structured user questions surface directly to the user, and direct user responses in the side pane or remote access immediately retract queued parent review turns. Approval of delegation is not approval of target tools. Parent-turn completion must not lose pending target approvals. A genuinely unavailable responder uses the existing deny/unavailable path; never force auto mode or bypass unattended headless sandboxes.

### Stop, cancellation and recovery

Add `delegation_cancel(requestId)` and a matching task-card action. The host checks ownership; cancellation of request A can never interrupt a later request B. Cancel queued work without starting the CLI; cancel running work through its target runtime, then report the observed terminal state. Repeated cancellation and completion/cancel races produce one final result. CLI failure and timeout are failures, not successful empty replies.

Stopping the parent reply does not cancel delegated work. Cancellation is an explicit task-card action or delegation_cancel call. Switching away from the view does not cancel the task. Completion remains available through the existing asynchronous result delivery. Deleting the origin cancels owned work and releases pending approvals. Disabling a target prevents new delegation admissions and cancels pending/running delegated work for it; existing history remains readable.

After restart, reconcile durable records against actual target execution. Resume only where the runtime can prove continuity; otherwise mark interrupted, preserve partial output and do not replay the task. Existing result correlation prevents duplicate terminal delivery. Native harness-owned subagent lifetimes are unaffected.

### Retire legacy skills after parity

After the acceptance criteria below pass, stop automatic skill installation in CodeCliService and remove the bundled `code-mate-claude-code`, `code-mate-codex` and `code-mate-opencode` resources and their skill-only preset fields. Retain CLI installation, authentication and terminal launch behavior.

Reconcile installed system-owned copies using the existing source/namespace ownership guard. User-created, imported or differently owned same-name skills and their files remain untouched. Repeated startup and install/update actions must not recreate retired builtins. Update the existing tool guide to teach Agent discovery and unified delegation; do not replace three shell skills with three new wrappers. Keep the old skills until replacement acceptance passes, rather than shipping an intermediate loss of capability.

### Delivery sequence

1. The user approved implementation in the development conversation and explicitly waived waiting for GitHub Approval. Stack the Spec on #21221 and preserve the current user test instance.
2. Core PR: implement discovery, the explicit delegation entry and project binding, reusing durable result delivery; verify AC1, AC2 and affected AC8 regressions.
3. Interaction PR: implement parent progress/approval presentation and precise cancellation/recovery; verify AC3–AC5 and run bounded real Codex, Claude Code and OpenCode scenarios for AC7 in an isolated profile/project.
4. Migration PR: retire only owned legacy skills after parity, update the tool guide and complete AC6/AC8 evidence before moving the Spec to implemented.

## Alternatives considered

- Rename the skills and update their settings links: smaller, but preserves two execution paths and inconsistent enablement/configuration.
- Delete the skills immediately and use `session_create` unchanged: loses explicit project selection, originating-session approval routing and task-specific cancellation.
- Change every cross-session message into interactive delegation: breaks existing headless messaging and its ownership boundaries.
- Use native subagent tools for all targets: native creation/control is not a portable cross-runtime contract, and local runtimes do not all expose Cherry tools.

## Verification

- AC1 — `src/main/ai/mcp/servers/agentCollaboration.ts`, `src/main/ai/mcp/servers/cherryAutonomyTools.ts`, and `src/main/ai/mcp/servers/__tests__/cherryAgentDelegate.integration.test.ts` filter disabled local Agents from discovery and recheck enablement before admission.
- AC2 — `src/main/ai/agentSession/AgentDelegationService.ts`, `src/main/ai/agentSession/__tests__/AgentDelegationService.test.ts`, and `src/main/ai/mcp/servers/__tests__/cherryAgentDelegate.integration.test.ts` enforce explicit/caller workspace binding, reject stale workspace IDs, and preserve ordinary cross-Agent session defaults.
- AC3 — `src/renderer/components/chat/messages/tools/AgentDelegationCard.tsx`, `src/renderer/components/chat/messages/tools/agent/__tests__/AgentDelegationCard.test.tsx`, and `src/main/ai/agentSession/AgentDelegationService.ts` implement parent progress cards and target approval/question routing without bypassing responder checks.
- AC4 — `src/main/ai/agentSession/AgentDelegationService.ts`, `src/main/ai/agentSession/__tests__/AgentDelegationService.test.ts`, and `src/main/ai/mcp/servers/__tests__/cherryAutonomyTools.test.ts` verify `delegation_cancel`, parent deletion, target disablement, and single-settlement completion/cancel races.
- AC5 — `src/main/ai/agentSession/AgentDelegationService.ts` and `src/main/ai/agentSession/__tests__/AgentDelegationService.test.ts` preserve partial output, report persisted child failures without error stacks, and reconcile restart state without replay or duplicate receipts.
- AC6 — `src/main/services/plugins/codeMateSkills.ts` and `src/main/services/cliHost/__tests__/CodeCliService.test.ts` retire system-owned `code-mate-claude-code`, `code-mate-codex`, and `code-mate-opencode` skills while preserving user skills and CLI install/auth/terminal flows.
- AC7 — Historical verification runs recorded in PR #21221 and #21432 exercised Codex, Claude Code, OpenCode, Qwen, MiniMax, and Hermes delegation flows alongside `src/main/ai/agentSession/__tests__/AgentDelegationService.test.ts` and `src/main/ai/mcp/servers/__tests__/cherryAgentDelegate.integration.test.ts`.
- AC8 — `resources/skills/cherry-agent-collaboration/SKILL.md`, `src/main/ai/agentSession/deliveryTurnContext.ts`, and `src/main/ai/agentSession/__tests__/deliveryTurnContext.test.ts` document and test the unified `agent_list` / `agent_delegate` / `delegation_cancel` boundary and retired legacy shell skills.

## Consequences

The target CLI controls model access and protocol features; installation alone cannot prove readiness. Existing local-runtime readiness checks and error diagnostics remain authoritative. Parent-routed approvals require explicit responder ownership rather than merely clearing a headless flag. Cancellation must bind to a run, not only a session, and startup recovery must not repeat file edits. Workspace selection expands a tool schema and must preserve existing ordinary session semantics. Legacy-skill removal remains gated by real replacement evidence; a failing or unavailable CLI acceptance scenario blocks claiming full retirement readiness.
