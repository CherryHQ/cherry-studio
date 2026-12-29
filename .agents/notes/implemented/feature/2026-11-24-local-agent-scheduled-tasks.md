# Agent Note: Scheduled tasks for local agents

Status: implemented

English | [中文](2026-11-24-local-agent-scheduled-tasks.zh.md)

## Problem

The scheduled-task selector and creation service reject every local Agent. The runtime already passes an unattended flag to the selected driver, but the native connection does not use it.

## Decision

Enable configured local agents in the existing scheduler and run history. Codex uses a read-only sandbox and disables native integrations. The Claude SDK receives only read tools with ambient settings and MCP disabled. The host passes through the configured provider endpoint, model, and credentials. The ACP host limits file reads to the workspace and denies writes, terminals, approvals, and elicitation. Connections rebuild when switching between interactive and unattended execution. Reuse the existing database fields.

Suspend active schedules in the same transaction as a local enablement change. Preserve individually paused schedules and apply the existing missed-run rules when an owner becomes available again. A partial ACP reply remains in the conversation when an output or request limit fails the run. Busy sessions yield a skipped run with no result notification. Existing scheduled notifications recover run identity from their deduplication key.

## Alternatives considered

Using a second CLI runner would duplicate session, cancellation, and result handling. Inheriting interactive permissions would let a saved session setting expand the scope of a recurring task.

## Verification

- AC1 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, `src/main/data/services/AgentTaskService.ts`, and `src/main/data/services/__tests__/AgentTaskService.test.ts` allow enabled local Agents to own scheduled tasks and reject disabled ones.
- AC2 — `packages/agent-runtime-codex/src/session.ts`, `packages/agent-runtime-codex/tests/session.test.ts`, `src/main/ai/runtime/LocalConnection.ts`, `src/main/ai/runtime/acp/AcpConnection.ts`, `packages/agent-runtime-acp/tests/runtime.test.ts`, `src/main/ai/runtime/claudeCode/LocalClaudeConnection.ts`, and `src/main/ai/runtime/claudeCode/__tests__/LocalClaudeConnection.test.ts` enforce unattended read-only execution and non-blocking denial of interactive approvals/elicitation.
- AC3 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/data/services/__tests__/AgentTaskService.integration.test.ts` persist scheduled replies, cancellation, and execution errors in run history.

## Consequences

The local CLI must be available and authenticated when the task fires. ACP agents may execute tools inside their own CLI process. Their native permission settings apply to those tools.
