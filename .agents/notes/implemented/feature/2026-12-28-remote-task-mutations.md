# Agent Note: Remote scheduled task mutations and execution controls

Status: implemented

English | [中文](2026-12-28-remote-task-mutations.zh.md)

## Problem

[Remote Task API and result discovery](2026-11-12-remote-task-api.md) delivered five read-only scheduled-task queries and deliberately deferred task CRUD and execution controls. A paired remote client can inspect scheduled tasks and run histories, but cannot create, edit, pause, resume, delete, trigger, or cancel runs.

Direct wiring onto existing Desktop services also had three ownership gaps: `AgentJobsService.runTask` returned a bare `boolean` without an authoritative `runId`, `JobManager.cancel` had no task or Agent ownership guard, and task mutations lacked a typed domain-error contract, workspace existence checks inside transactions, and optimistic concurrency protection.

## Decision

Add seven scheduled-task mutation and execution-control RPCs as durable `commandId`-backed commands (`commandMethod`) under the existing Agent grant without adding any new `connection.hello` capability flag (matching [Remote Task API and result discovery](2026-11-12-remote-task-api.md)), keeping `packages/remote-protocol/src/agent/tasks.ts` as the single source of strict wire schemas:

- Durable `commandId`-backed lifecycle and edit RPCs returning `{ task: TaskDetail }` in their command receipts: `agent.tasks.pause`, `agent.tasks.resume` (strict scheduling-state transitions rejecting `completed` and `missed` tasks), and `agent.tasks.update` (partial patch requiring at least one mutable field, including `expectedUpdatedAt` optimistic concurrency in canonical command identity, and leaving Desktop `channelIds` subscriptions preserved and absent from the wire contract).
- Durable `commandId`-backed creation, deletion, and run-control RPCs: `agent.tasks.run` (`{ taskId, runId }`), `agent.tasks.runs.cancel` (`{ taskId, runId, disposition }`), `agent.tasks.create` (`{ taskId }`), and `agent.tasks.delete` (`{ taskId, deleted: true }`, with optional `deleteConversations`). Canonical command encoding prevents `commandId` reuse with altered payloads across all seven methods and lets clients reconcile uncertain outcomes through `agent.commands.get`.

Keep all domain invariants in Main owner services (`AgentJobsService`, `AgentTaskService`, `AgentTaskConversationService`, `JobScheduleService`, `AgentChannelService`) and keep `src/main/services/remoteAccess/agentTaskMutations.ts` a thin adapter with compile-time exhaustive mappers, server-side `agentId` resolution for by-`taskId` operations, and post-`await` `requireAgent()` checks:

- Introduce a closed 12-code `AgentTaskDomainError` union mapped exhaustively to `RemoteFailure['reason']`, plus `notDoctorAgent`, execution-scoped enabled local-Agent checks (`create`, `resume`, and `run` require an enabled local Agent, while editing and pausing existing paused tasks remain allowed without arming execution), and transactional `agentWorkspaceService.getRowByIdTx` checks.
- Add transactional `createTaskTx` + `afterTaskCreated` and serialized `runTaskNow`. `runTaskNow` enters `AgentJobsService`'s per-task `taskLocks` critical section shared with `deleteTask`, `runTask`, and `cancelTaskRun` before transaction admission so concurrent runs cannot escape async deletion cleanup, enqueues the job and writes its queued audit row (`agentTaskRunService.recordQueuedTx`) in the same SQLite transaction as the command receipt so the returned `runId` is immediately readable via `agent.tasks.runs.get`, and relies solely on `JobManager.enqueueTx`'s post-commit observer for enqueue membership notifications.
- Add serialized `cancelTaskRun` verifying task visibility, run membership, job type/schedule identity, and active run status before cancelling.
- Advance `job_schedule.updatedAt` monotonically (`jobScheduleService.touchUpdatedAtTx`) whenever `AgentTaskConversationService` binds or unbinds a task conversation so stale `expectedUpdatedAt` patches detect unbinding across conversation archive and restore.
- Represent `timeoutMinutes` on the wire as `0` (no timeout, mapped to internal `null`) or `[1..10080]` minutes (7-day cap preventing 32-bit timer overflow).

## Alternatives considered

- Adding a flat per-feature `connection.hello` task-mutation version flag was rejected to stay consistent with [Remote Task API and result discovery](2026-11-12-remote-task-api.md) ("No new hello flags") and avoid `connection.hello` flag sprawl; clients rely on JSON-RPC `METHOD_NOT_FOUND` on older hosts.
- Exposing `pause`, `resume`, and `update` as direct non-receipt RPCs was rejected because `remote-agent-access.md` requires `commandId` on every business mutation and replaying an `update` with `expectedUpdatedAt` after a dropped response requires durable command receipts.
- Calling `AgentJobsService.runTask` directly and guessing the newest run row from `listTaskRuns` was rejected because concurrent scheduled or manual triggers race and break `commandId` idempotency.
- Exposing Desktop `channelIds` over the remote contract was rejected because channel routing is Desktop-owned and requires separate configuration scope.
- Splitting task mutations into a separate pairing grant or protocol v2 bump was rejected because the existing Agent grant and additive RPC methods preserve full v1 compatibility.

## Verification

- AC1 — `packages/remote-protocol/src/agent/tasks.ts`, `packages/remote-protocol/src/agent.ts`, and `packages/remote-protocol/tests/tasks.test.ts` enforce strict `commandMethod` schemas across all seven task mutations (`timeoutMinutes` `0` or `[1..10080]`, private field rejection) and verify canonical command identity encoding (including `expectedUpdatedAt`) without modifying `connection.hello`.
- AC2 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/services/remoteAccess/agentTaskMutations.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` verify serialized `runTaskNow` (against concurrent `deleteTask` async cleanup), atomic enqueue + queued audit row creation with a single post-commit enqueue membership notification, immediate `agent.tasks.runs.get` readability, and `commandId` replay idempotency.
- AC3 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/services/remoteAccess/agentTaskMutations.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` verify serialized `cancelTaskRun` ownership checks, non-task job rejection, and active-state `CONFLICT` handling for `agent.tasks.runs.cancel`.
- AC4 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/data/services/AgentTaskService.ts`, `src/main/data/services/AgentTaskConversationService.ts`, `src/main/data/services/JobScheduleService.ts`, `src/main/data/services/AgentChannelService.ts`, `src/main/ipc/handlers/ai.ts`, `src/main/services/remoteAccess/agentTaskMutations.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` verify `createTaskTx`/`afterTaskCreated`, durable command receipts with replay and `IDEMPOTENCY_CONFLICT` across `update`/`pause`/`resume`, `expectedUpdatedAt` conflict detection including bound-conversation unbinding on archive/restore, Desktop `channelIds` preservation, strict `pauseTask`/`resumeTask` transitions, and `deleteTask` with `deleteConversations` busy `CONFLICT`.
- AC5 — `src/main/ai/agents/AgentJobsService.ts`, `src/main/data/services/AgentTaskService.ts`, `src/main/services/remoteAccess/agentTaskMutations.ts`, `src/main/services/remoteAccess/agentHandlers.ts`, `src/main/ai/agents/__tests__/AgentJobsService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` verify the 12-code `AgentTaskDomainError` mapping, `notDoctorAgent` guards, execution-scoped enabled local-Agent checks (allowing edits/pauses on disabled local Agents while blocking `create`/`resume`/`run`), transactional workspace validation, server-side `agentId` resolution, and post-`await` `requireAgent()` enforcement.
- AC6 — `packages/remote-protocol/README.md`, `.changeset/remote-protocol-task-mutations.md`, `src/main/services/remoteAccess/__tests__/agentTaskQueries.test.ts`, and `src/main/ipc/handlers/__tests__/ai.test.ts` preserve backward-compatible v1 protocol behavior (no new `connection.hello` flags, `METHOD_NOT_FOUND` on older hosts), read-only task queries, Desktop IPC error mapping, and protocol release documentation.

## Consequences

Remote clients cannot view or modify Desktop channel subscriptions on tasks; any future channel management requires an explicit contract extension. An `agent.tasks.update` without `expectedUpdatedAt` applies last-write-wins semantics, so clients wanting conflict detection must pass the last observed `updatedAt`. Because no new `connection.hello` capability flag is added, older hosts return JSON-RPC `METHOD_NOT_FOUND` for these seven methods; mobile clients coordinate adoption with the `@cherrystudio/remote-protocol` minor release and handle `METHOD_NOT_FOUND` gracefully on older hosts.
