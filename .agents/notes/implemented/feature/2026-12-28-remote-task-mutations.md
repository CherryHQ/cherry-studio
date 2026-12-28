# Agent Note: Remote scheduled task mutations and execution controls

Status: implemented

English | [中文](2026-12-28-remote-task-mutations.zh.md)

## Problem

[Remote Task API and result discovery](2026-11-12-remote-task-api.md) delivered five read-only scheduled-task queries and deliberately deferred task CRUD and execution controls. A paired remote client can inspect scheduled tasks and run histories, but cannot create, edit, pause, resume, delete, trigger, or cancel runs.

Direct wiring onto existing Desktop services also had three ownership gaps: `AgentJobsService.runTask` returned a bare `boolean` without an authoritative `runId`, `JobManager.cancel` had no task or Agent ownership guard, and task mutations lacked a typed domain-error contract, workspace existence checks inside transactions, and optimistic concurrency protection.

## Decision

Add seven scheduled-task mutation and execution-control RPCs as a backward-compatible v1 extension under the existing Agent grant without adding any new `connection.hello` capability flag (matching [Remote Task API and result discovery](2026-11-12-remote-task-api.md)), keeping `packages/remote-protocol/src/agent/tasks.ts` as the single source of strict wire schemas:

- Direct idempotent RPCs: `agent.tasks.pause`, `agent.tasks.resume` (strict scheduling-state transitions rejecting `completed` and `missed` tasks), and `agent.tasks.update` (partial patch requiring at least one mutable field, supporting optional `expectedUpdatedAt` optimistic concurrency, and leaving Desktop `channelIds` subscriptions preserved and absent from the wire contract).
- Durable `commandId`-backed command RPCs: `agent.tasks.run`, `agent.tasks.runs.cancel`, `agent.tasks.create`, and `agent.tasks.delete` (with optional `deleteConversations`). Canonical command encoding prevents `commandId` reuse with altered payloads.

Keep all domain invariants in Main owner services (`AgentJobsService`, `AgentTaskService`, `AgentChannelService`) and keep `src/main/services/remoteAccess/agentTaskMutations.ts` a thin adapter with compile-time exhaustive mappers, server-side `agentId` resolution for by-`taskId` operations, and post-`await` `requireAgent()` checks:

- Introduce a closed 12-code `AgentTaskDomainError` union mapped exhaustively to `RemoteFailure['reason']`, plus `notDoctorAgent`, enabled local-Agent, and transactional `agentWorkspaceService.getRowByIdTx` checks.
- Add transactional `createTaskTx` + `afterTaskCreated` and `runTaskTx` + `afterTaskRunEnqueued`. `runTaskTx` enqueues the job and writes its queued audit row (`agentTaskRunService.recordQueuedTx`) in the same SQLite transaction as the command receipt so the returned `runId` is immediately readable via `agent.tasks.runs.get` without racing post-commit microtasks.
- Add serialized `cancelTaskRun` verifying task visibility, run membership, job type/schedule identity, and active run status before cancelling.
- Represent `timeoutMinutes` on the wire as `0` (no timeout, mapped to internal `null`) or `[1..10080]` minutes (7-day cap preventing 32-bit timer overflow).

## Alternatives considered

- Adding a flat per-feature `connection.hello` task-mutation version flag was rejected to stay consistent with [Remote Task API and result discovery](2026-11-12-remote-task-api.md) ("No new hello flags") and avoid `connection.hello` flag sprawl; clients rely on JSON-RPC `METHOD_NOT_FOUND` on older hosts.
- Calling `AgentJobsService.runTask` directly and guessing the newest run row from `listTaskRuns` was rejected because concurrent scheduled or manual triggers race and break `commandId` idempotency.
- Exposing Desktop `channelIds` over the remote contract was rejected because channel routing is Desktop-owned and requires separate configuration scope.
- Splitting task mutations into a separate pairing grant or protocol v2 bump was rejected because the existing Agent grant and additive RPC methods preserve full v1 compatibility.

## Verification

- AC1 — `packages/remote-protocol/src/agent/tasks.ts`, `packages/remote-protocol/src/agent.ts`, and `packages/remote-protocol/tests/tasks.test.ts` enforce strict schemas (`timeoutMinutes` `0` or `[1..10080]`, private field rejection) and verify canonical command identity encoding without modifying `connection.hello`.
- AC2 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/services/remoteAccess/agentTaskMutations.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` verify atomic `runTaskTx` enqueue + queued audit row creation so `agent.tasks.run` returns an authoritative `runId` immediately readable via `agent.tasks.runs.get` with `commandId` replay idempotency.
- AC3 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/services/remoteAccess/agentTaskMutations.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` verify serialized `cancelTaskRun` ownership checks, non-task job rejection, and active-state `CONFLICT` handling for `agent.tasks.runs.cancel`.
- AC4 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/data/services/AgentTaskService.ts`, `src/main/data/services/AgentChannelService.ts`, `src/main/ipc/handlers/ai.ts`, `src/main/services/remoteAccess/agentTaskMutations.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` verify `createTaskTx`/`afterTaskCreated`, `updateTask` (`expectedUpdatedAt` conflict detection and Desktop `channelIds` preservation), strict `pauseTask`/`resumeTask` transitions, and `deleteTask` with `deleteConversations` busy `CONFLICT`.
- AC5 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/data/services/AgentTaskService.ts`, `src/main/services/remoteAccess/agentTaskMutations.ts`, `src/main/services/remoteAccess/agentHandlers.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` verify the 12-code `AgentTaskDomainError` mapping, `notDoctorAgent` and enabled local-Agent guards, transactional workspace validation, server-side `agentId` resolution, and post-`await` `requireAgent()` enforcement.
- AC6 — `packages/remote-protocol/README.md`, `.changeset/remote-protocol-task-mutations.md`, `src/main/services/remoteAccess/__tests__/agentTaskQueries.test.ts`, and `src/main/ipc/handlers/__tests__/ai.test.ts` preserve backward-compatible v1 protocol behavior (no new `connection.hello` flags, `METHOD_NOT_FOUND` on older hosts), read-only task queries, Desktop IPC error mapping, and protocol release documentation.

## Consequences

Remote clients cannot view or modify Desktop channel subscriptions on tasks; any future channel management requires an explicit contract extension. Direct `agent.tasks.update` without `expectedUpdatedAt` applies last-write-wins semantics, so clients wanting conflict detection must pass the last observed `updatedAt`. Because no new `connection.hello` capability flag is added, older hosts return JSON-RPC `METHOD_NOT_FOUND` for these seven methods; mobile clients coordinate adoption with the `@cherrystudio/remote-protocol` minor release and handle `METHOD_NOT_FOUND` gracefully on older hosts.
