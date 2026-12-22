# Agent Note: Resume Pi Durable work when background Bash finishes

Status: proposed

English | [中文](2026-12-22-pi-durable-bash-wakeup.zh.md)

## Problem

A user asks the Agent to compress a video and check its quality. Bash returns a running receipt, the Agent reports progress and the turn ends. The encode succeeds, but the quality check waits for another user message. Keeping the turn open would also keep it open for a development server.

## Proposal

For eligible desktop Pi Durable root tasks, this proposal supersedes the prohibition on starting a model turn at completion in both the [shared terminal contract](../architecture/2026-11-14-shared-agent-terminal.md#background-execution-and-retention) and [Bash wait AC6](2026-12-22-pi-durable-bash-wait.md#completion). Only the session layer may admit that continuation. Shared terminal AC16 still applies. Agent Stop, reconnect and task management alone never trigger a turn. Preserve the two clocks, process ownership and cleanup. A new model turn continues the [existing product reply](../../implemented/bug-fix/2026-11-09-agent-background-reply-continuity.md). The model decides what work remains.

### Eligibility and ownership

At launch, bind managed desktop Pi Durable Bash to the session, native root thread, branch, originating reply, tool call and execution. Arm automatic continuation only after a running receipt for an explicit background start, automatic promotion or manual promotion. Reconcile an exit racing receipt publication. A synchronous result needs no notification. Changing task controls later cannot grant or revoke eligibility retroactively. Check current tool permissions on every subsequent call.

Successful exit, nonzero exit and deadline expiry qualify. User stop of the task, takeover or explicit cancellation of its owning work suppress automatic continuation, including queued wakes. Preserve task status and any ordinary same-thread reporting. Agent Stop leaves retained processes running. Archive, deletion or branch replacement invalidate pending wakes. Restoring the session cannot revive them. Child threads keep their own passive notifications. Never forward them to the root. Compatibility paths, sandbox, PowerShell, persistent terminals and other runtimes gain no wake.

### Service dependencies and initialization

Arrows point from consumer to provider. Solid edges show relevant existing lifecycle dependencies. The dashed edge is proposed. All three Main services initialize at `Phase.WhenReady`.

```mermaid
flowchart TD
  Delivery[AgentSessionDeliveryService] --> Runtime[AgentSessionRuntimeService]
  Delivery --> Streams[AiStreamManager]
  Delivery -.-> Terminal[TerminalService]
  Runtime --> Terminal
  Terminal --> Utility[UtilityProcessManager]
  Terminal --> Workspace[AgentWorkspaceStorageService]
```

| Component | Existing responsibility | Proposed change |
| --- | --- | --- |
| `TerminalService` | Own processes, output and completion records and emit `onDidChange` | Store provenance and delivery state on the record. Expose synchronous conditional claim, acknowledge, release and invalidate operations. Signal completion once both receipt and final state are available. Keep session services out of its dependencies. |
| `AgentSessionRuntimeService` | Manage runtimes, execution heads and `onTurnTerminal` | Resolve the native root, branch and original reply and expose continuation on the existing reply. Distinguish real settlement, row rollover and user cancellation. |
| `AgentSessionDeliveryService` | Serialize session dispatch and handle availability and retry | Add `TerminalService` to `@DependsOn`. Subscribe to completion and turn settlement, batch by owner and dispatch. Unsubscribe first on shutdown. Defer during write quiescence and rescan on resume. |
| `AiStreamManager` | Provide `withDispatchLock`, `whenTerminalDispatchSettled` and `hasLiveStream` | Reuse the lock. Revalidate streams, runtime availability and reply ownership under it. Release after admission, before waiting for inference. |
| Pi Durable desktop adapter | Read completions through `TerminalTools` | Claim conditionally in `beforeRequest` and acknowledge by token in `afterResponse`. Finalize by token on failure, cancellation or close. Leave new turn dispatch to the session layer. |

Events only prompt re-evaluation. Subscribe before scanning and rescan on reconnect. The dispatcher and adapter share atomic operations on the terminal record so the runtime never depends back on delivery. Record the claim before calling the model. Preserve process ownership and stop handling.

### Completion state machine

Key results by session, native thread and execution. Allow at most one in-flight batch per reply owner. A claim token identifies the owner generation, batch and attempt. The submission ID stays stable across retries. Acknowledgement and release require the current token. Ignore late callbacks. Hold an ambiguous claim while looking up submission status. Release only after confirmed non-admission.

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
  s3 --> s4: Response accepted
  s3 --> s2: Failure with budget
  s2 --> s5: Admit while idle
  s5 --> s4: Response accepted
  s5 --> s1: Cancel or invalidate
  s5 --> s6: Failure with budget
  s3 --> s7: Failure without budget
  s6 --> s1: Cancel or invalidate
  s6 --> s5: Retry same submission
  s5 --> s7: Failure without budget
```

The chart projects one task. Settlement changes the next route without revoking an in-flight claim. Cancellation invalidates the token and cannot recall data already sent. Acknowledged, cancelled and exhausted end automatic delivery. Existing task retention still applies.

- Active. Claim a bounded batch at the next model request. Preserve the foreground tool and include its result. A completion arriving after the snapshot stays pending. If the turn settles without that request, reconsider it immediately for idle delivery.
- Idle. Reuse Session Delivery dispatch serialization, busy checks and retry handling. Admit a typed `shell-task` continuation with a stable submission ID. Bind the batch to that submission before inference and exclude it from ordinary injection. A duplicate event, reconnect or ambiguous admission must reconcile the same ID before any retry. If a user input wins admission, honor its reply boundary and never attach old work to an unrelated branch.
- Acknowledge only the captured executions after an accepted model response (`stop`, `length` or `toolUse`). Hold the claim while a request is in flight. On transport failure release the active claim or retry the admitted continuation under the same ID. Respect cancellation first. Use bounded retries, then retain the status for inspection without an automatic retry loop. Never restart Bash. This prevents duplicate logical delivery but cannot guarantee exactly one provider request after a lost response.

### Conversation and lifetime

Send a trusted automatic event with execution and tool call IDs, exit code or stop reason, cleanup state and output cursor. Read logs on demand. Treat command text and output as untrusted data. The event cannot answer a pending question or grant permission. Keep the current task panel and append subsequent work to the owning assistant reply with its existing history and usage. Never persist a synthetic user message, second tool result or extra assistant row. A normal self-message via `AgentSessionDeliveryService.accept()` would create a message, so reuse scheduling independently of that write.

Ending a turn or disconnecting the desktop adapter releases model resources. Main retains the task and can reopen the owning runtime while the app is running. Do not keep the app alive on quit or promise recovery of a live process across restart.

## Alternatives considered

- Only inject at the next request. An idle Agent never checks the video.
- Always enqueue a new turn. This duplicates work already consumed in an active turn and can split a reply.
- Poll or keep a model turn open. A resident process can occupy the session indefinitely.

## Acceptance criteria

- AC1 — Start a real encode lasting over 120 seconds. After the first reply settles, send no further input. The same process completes, the Agent checks the artifact once and the original reply gains the result. Capture tool calls, turn boundaries and message IDs. (verification: Electron with a real model)
- AC2 — An explicit background command finishes while a foreground tool runs. The next request contains both results and no extra turn follows. If settlement wins instead, one idle continuation receives the result. (verification: Pi Durable harness request capture)
- AC3 — Exercise immediate exit, manual promotion, multiple completions before and during a claim, replay, a failed request and a user input racing admission. Each eligible result reaches one successful consumer in its owning context. No command reruns or duplicate replies occur. (verification: terminal and session integration tests)
- AC4 — Nonzero exit and deadline expiry report actual outcomes. Stop, takeover, cancellation, archive and restore, branch replacement, deletion, child tasks and compatibility launches cause no unsolicited root turn. A later policy change does not reclassify a launch. (verification: Main lifecycle tests)
- AC5 — Disconnect after the first answer with Main alive. Completion resumes the owning reply once without polling, including after reconnect. Quit follows normal cleanup. (verification: Electron lifecycle test)
- AC6 — Inspect the model request and persisted transcript. The bounded notice contains no raw logs, supplies no approval and creates no user input. A pending permission remains unresolved. The task panel, reply identity, prior text and usage remain intact. (verification: harness, persistence and renderer tests)
- AC7 — The active turn claims task one, task two finishes and the turn settles. Idle admission of task two must wait for acknowledgement or release of task one. Late callbacks from earlier attempts cannot acknowledge a newer batch. (verification: state model and session dispatch race tests)

## Model coverage

TLC and TLA-ts 0.0.22 check the same TLA+ model with two receipted tasks under one owner and at most one retry per task. The 282 distinct states cover single admission and consumption, exclusive routes, cancellation finality, acknowledgement matching successful consumption, retry without readmission, deadlock freedom and eventual settlement of pending results under weak fairness. Removing the in-flight guard allows idle admission of task two after the first four steps of AC7 and violates exclusivity.

The model abstracts admission and token validation as atomic steps and cancels the entire owner. Late token comparisons, new user inputs, crash recovery, permissions, payloads and live inference require implementation tests.

## Risks

Automatic inference costs tokens and can chain more background work. Apply existing run budgets and permission checks across continuations. Coalesce ready results by owner and never wake on output alone. A lost host or exhausted retry budget can leave a task without follow-up. Surface the last known state without claiming success.
