# Agent Note: Resume Pi Durable work when background Bash finishes

Status: implemented

English | [中文](2026-12-22-pi-durable-bash-wakeup.zh.md)

## Problem

A user asks the Agent to compress a video and check its quality. Bash returns a running receipt, the Agent reports progress and the turn ends. Previously the encode succeeded, but the quality check waited for another user message. Keeping the turn open would also keep it open for a development server.

## Decision

For eligible desktop Pi Durable root tasks, this decision supersedes the prohibition on starting a model turn at completion in both the [shared terminal contract](../../implemented/architecture/2026-11-14-shared-agent-terminal.md#background-execution-and-retention) and [Bash wait AC6](../../implemented/feature/2026-12-22-pi-durable-bash-wait.md#completion). Only the session layer may admit that continuation. Shared terminal AC16 still applies. Agent Stop, reconnect and task management alone never trigger a turn. Preserve the two clocks, process ownership and cleanup. A new model turn continues the [existing product reply](../../archived/bug-fix/2026-11-09-agent-background-reply-continuity.md). The model decides what work remains.

### Eligibility and ownership

At launch, bind managed desktop Pi Durable Bash to the session, native root thread, branch, originating reply, tool call and execution. Arm automatic continuation only after a running receipt for an explicit background start, automatic promotion or manual promotion. Reconcile an exit racing receipt publication. A synchronous result needs no notification. Changing task controls later cannot grant or revoke eligibility retroactively. Check current tool permissions on every subsequent call.

Successful exit, nonzero exit and deadline expiry qualify. User stop of the task, takeover or explicit cancellation of its owning work suppress automatic continuation, including queued wakes. Preserve task status and any ordinary same-thread reporting. Agent Stop leaves retained processes running. Archive, deletion or branch replacement invalidate pending wakes. Restoring the session cannot revive them. Child threads keep their own passive notifications. Never forward them to the root. Compatibility paths, sandbox, PowerShell, persistent terminals and other runtimes gain no wake.

### Service dependencies and initialization

Arrows point from consumer to provider at `Phase.WhenReady`. Registering a callback does not add a reverse lifecycle dependency.

```mermaid
flowchart TD
  Delivery[AgentSessionDeliveryService] --> Runtime[AgentSessionRuntimeService]
  Delivery --> Streams[AiStreamManager]
  Dispatch[AgentTaskNotificationDispatchService] --> Delivery
  Dispatch --> Runtime
  Dispatch --> Streams
  Dispatch --> Tasks[AgentTaskNotificationService]
  Runtime --> Tasks
  Tasks --> Terminal[TerminalService]
  Runtime --> Terminal
  Terminal --> Utility[UtilityProcessManager]
  Terminal --> Workspace[AgentWorkspaceStorageService]
```

| Component | Existing responsibility | Completion handling |
| --- | --- | --- |
| `TerminalService` | Own processes and output | Report reservations, resource changes and conversation closure synchronously. Keep reply and delivery state out of Terminal. |
| `AgentTaskNotificationService` | Own the eight-state machine below | Bind ownership at reservation and reconcile exit with receipt publication. Both paths share atomic claims, acknowledgement, cancellation, batches, submission IDs and retry budgets. |
| `AgentTaskNotificationDispatchService` | Schedule idle continuation | Register an idle handler with the session queue and subscribe to readiness. Reconcile submissions and admit continuations under the dispatch lock. Schedule retries and remove subscriptions and timers at shutdown. |
| `AgentSessionRuntimeService` | Manage runtimes, execution heads and `onTurnTerminal` | Resolve the native root, branch and original reply and expose continuation on the existing reply. Distinguish real settlement, row rollover and user cancellation. |
| `AgentSessionDeliveryService` | Serialize session work | Run the registered idle handler after accepted messages. Rescan on write resume without depending on terminal or notification protocols. |
| `AiStreamManager` | Provide `withDispatchLock`, `whenTerminalDispatchSettled` and `hasLiveStream` | Reuse the lock. Revalidate streams, runtime availability and reply ownership under it. Release after admission, before waiting for inference. |
| Pi Durable desktop adapter | Read completions through `TerminalTools` | Claim conditionally in `beforeRequest` and acknowledge by token in `afterResponse`. Finalize by token on failure, cancellation or close. Leave new turn dispatch to the session layer. |

Events only prompt re-evaluation. Subscribe before scanning and rescan on reconnect. The dispatcher and adapter share atomic operations on the notification record so the runtime never depends back on delivery. Record the claim before calling the model. Preserve process ownership and stop handling.

### Completion state machine

Key results by session, native thread and execution. Allow at most one in-flight batch per reply owner. A claim token identifies the owner generation, batch and attempt. The submission ID stays stable across retries. Acknowledgement and release require the current token. Ignore late callbacks. Hold an ambiguous claim while looking up submission status. Release only after confirmed non-admission.

Single-task cancellation removes only that execution. Only owner-wide invalidation advances the generation. Each execution shares three attempts across routes. Refund unadmitted work and group idle batches by remaining budget. Index pending work by owner so sweeps avoid repeated scans of historical executions. Resubscribe on restart and dispose event sources at destruction.

```mermaid
stateDiagram-v2
  s0: Running
  s1: Cancelled
  s2: Pending
  s3: Active request
  s4: Acknowledged
  s5: Idle continuation
  s6: Retry pending
  s7: Exhausted
  [*] --> s0
  s0 --> s1: Cancel or invalidate
  s0 --> s2: Command ends
  s2 --> s1: Cancel or invalidate
  s2 --> s3: Claim in turn
  s3 --> s1: Cancel or invalidate
  s3 --> s4: Matching request accepted
  s3 --> s2: Failure with budget
  s2 --> s5: Admit while idle
  s5 --> s4: Matching request accepted
  s5 --> s1: Cancel or invalidate
  s5 --> s6: Failure with budget
  s3 --> s7: Failure without budget
  s6 --> s6: Unrelated answer ignored
  s6 --> s1: Cancel or invalidate
  s6 --> s5: Retry same event with remaining budget
  s5 --> s7: Failure without budget
```

The chart projects one task. Settlement changes the next route without revoking an in-flight claim. Cancellation invalidates the token and cannot recall data already sent. Acknowledged, cancelled and exhausted end automatic delivery. Existing task retention still applies.

- Active. Claim a bounded batch at the next model request. Preserve the foreground tool and include its result. A completion arriving after the snapshot stays pending. If the turn settles without that request, reconsider it immediately for idle delivery.
- Idle. Reuse Session Delivery dispatch serialization and busy checks. Admit a typed `cherry.shell-task-notification` continuation with a stable submission ID. Bind the batch to that submission before inference and exclude it from ordinary injection. A duplicate event, reconnect or ambiguous admission must reconcile the same ID before any retry. If a user input wins admission, honor its reply boundary and never attach old work to an unrelated branch.
- Acknowledge only the captured executions after an accepted model response (`stop`, `length` or `toolUse`). Hold the claim while a request is in flight. On transport failure release the active claim or retry the admitted continuation under the same ID. Respect cancellation first. Use bounded retries, then retain the status for inspection without an automatic retry loop. Never restart Bash. This prevents duplicate logical delivery but cannot guarantee exactly one provider request after a lost response.

### Conversation and lifetime

Pi Durable 1.7.0 rejects an ordinary continuation after an answer before request hooks run. The patch exempts only the first request of the current task with an explicit notification matching its first entry. Inheriting the first entry of a failed run does not inherit that flag.

The driver declares continuation support. Atomically admit a native `continue` and record a metadata-only event on idle delivery. Reuse the event ID across retries and track the specific native submission for each attempt. Only its own answer proves delivery. Both routes inject a system event into the matching request without persisting synthetic user content in native history.

Send a trusted automatic event with execution and tool call IDs, exit code or stop reason, cleanup state and output cursor. Read logs on demand. Treat command text and output as untrusted data. The event cannot answer a pending question or grant permission. Keep the current task panel and append subsequent work to the owning assistant reply with its existing history and usage. Never persist a synthetic user message, second tool result or extra assistant row. A normal self-message via `AgentSessionDeliveryService.accept()` would create a message, so reuse scheduling independently of that write.

Ending a turn or disconnecting the desktop adapter releases model resources. Main retains the task and can reopen the owning runtime while the app is running. Do not keep the app alive on quit or promise recovery of a live process across restart.

## Alternatives considered

- Only inject at the next request. An idle Agent never checks the video.
- Always enqueue a new turn. This duplicates work already consumed in an active turn and can split a reply.
- Poll or keep a model turn open. A resident process can occupy the session indefinitely.

## Consequences

Automatic inference costs tokens and can chain more background work. Apply existing run budgets and permission checks across continuations. Coalesce ready results by owner and never wake on output alone. A lost host or exhausted retry budget can leave a task without follow-up. Surface the last known state without claiming success.

## Verification

- AC1 — In Electron with DeepSeek Flash a 138-second encode moved to background after 120 seconds. Without another input, one ffprobe call appended the verified 1380 frames and 1670287 bytes to the same reply.
- AC2 — `durableBashWakeup.native.test.ts` and Electron covered completion during foreground work. The model returned exit code 14 and FOREGROUND_OK in the same turn with no extra turn.
- AC3 — `durableBashWakeup.native.test.ts` and `ShellCompletionStateMachine.native.test.ts` covered immediate exit, manual promotion, separate batches, user input races and retry under one submission without command replay.
- AC4 — `ShellCompletionStateMachine.native.test.ts`, `TerminalTools.native.test.ts` and `durableBashWakeup.native.test.ts` covered stop, takeover, deadlines, archive and restore, branch invalidation, child tasks and policy changes.
- AC5 — After `closeSession` in Electron Main, command exit reopened the runtime. The existing reply reported random exit code 13, matching the terminal.
- AC6 — `durableBashWakeup.native.test.ts` checked raw log exclusion, unresolved approval, reply identity and task retention. Three Electron inputs produced three assistant replies.
- AC7 — `ShellCompletionStateMachine.native.test.ts` replayed the two-task race. An in-flight batch blocked a second claim and a stale token could not acknowledge a newer batch.

### Model coverage

TLA-ts 0.0.24 explored 1,004 distinct states with two tasks, two attempts each, individual cancellation and an unrelated answer. Exclusivity, cancellation, single consumption and eventual settlement under weak fairness passed. Mutating sibling token validity, accepting an unrelated answer and resetting the route budget violated LiveToken, Ack and Bound respectively. The model abstracts run identity. Native tests cover message roles and runtime behavior.
