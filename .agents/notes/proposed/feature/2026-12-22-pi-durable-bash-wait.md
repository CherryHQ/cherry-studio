# Agent Note: Let long Pi Durable Bash commands continue after the foreground wait

Status: proposed

English | [中文](2026-12-22-pi-durable-bash-wait.zh.md)

## Problem

A video encode can take 15 minutes. Today the desktop wrapper supplies `timeout: 120` even for `run_in_background: true`. Terminal Host turns that value into a deadline and can stop the encoder after Bash has already returned a running receipt. Retrying can overwrite partial output or repeat other side effects.

## Proposal

Change only desktop Pi Durable Bash calls that support managed background execution and expose the task controls. This narrows the [default shell timeout decision](../../implemented/bug-fix/2026-11-12-pi-shell-default-timeout.md) while preserving the [shared terminal contract](../architecture/2026-11-14-shared-agent-terminal.md). Keep existing behavior for sandboxed Bash, profiles without task controls, PowerShell, persistent terminals and other runtimes. Never leave the sandbox to continue a command.

### Two clocks

| Start | Foreground wait | Execution deadline |
| --- | --- | --- |
| Foreground, omitted `timeout` | Promote after 120 s if still running | None |
| Foreground, explicit `timeout` | Wait up to 120 s or until the deadline, whichever comes first | Stop at the requested time |
| `run_in_background: true`, omitted `timeout` | Return on admission | None |
| `run_in_background: true`, explicit `timeout` | Return on admission | Stop at the requested time |

The Bash schema and description must explain both clocks in seconds. Keep native validation. Measure both from the original launch, excluding approval time. Only an explicit timeout sets `deadlineAt`. At equality the deadline wins. A 900-second encode promoted at 120 seconds has 780 seconds left. Manual promotion preserves the same deadline. Output activity resets neither clock.

### Ownership and races

Pi Durable selects the policy. The terminal adapter bounds its foreground wait and requests the existing `promote` operation. Terminal Host alone commits retention and enforces deadlines. Keep the process, approval, execution identity and output stream. Never abort the command to end a wait, restart it, append `&`, or create a second task registry.

Return a single running receipt with `executionId`, `outputCursor`, bounded output and the reason for returning early only after confirmed retention. Explain how to use `shell_task_list`, `shell_task_read` and `shell_task_stop`. If exit wins, drain output and return the real result. If Stop or deadline wins, report that outcome. If promotion is rejected, reconcile with Host state. Respect takeover and existing retention. Stop any remaining turn-owned execution through normal cleanup and report failure, including unconfirmed cleanup.

After promotion, Agent Stop and runtime reconnection leave the task running. Explicit task stop, conversation deletion and app shutdown retain their existing cleanup rules. A shell root exiting still triggers descendant cleanup. No survival across app restart is promised.

### Completion

[Bash completion wakeups](../../implemented/feature/2026-12-22-pi-durable-bash-wakeup.md) define an exception to the idle rule below, AC6 and the [shared terminal completion rule](../architecture/2026-11-14-shared-agent-terminal.md#background-execution-and-retention) for eligible managed root tasks only. All other tasks retain passive delivery.

Update the existing task record immediately. For a running receipt, queue one bounded summary for the owning conversation’s next model request, including a subsequent step in the same turn. Include execution identity, actual exit status or stop reason, and the output cursor. Keep logs behind task reads. Deduplicate by execution across reconnects and replay. Never create a second tool result or deliver to another conversation. Passive delivery waits for the next request. Discard pending delivery when the conversation is deleted.

## Alternatives considered

- Raising the default only moves the failure to longer jobs. Exempting explicit background starts alone still penalizes underestimated foreground work.
- A new model-facing wait parameter adds another prediction for the model to make. The existing receipt and task tools already support continuation.
- Automatically starting a model turn on completion spends tokens without a user request and changes session scheduling.

## Acceptance criteria

- AC1 — Short commands preserve output and exit status. Invalid timeouts fail before launch. Unsupported paths keep their existing schema and behavior. (verification: Pi Durable adapter tests)
- AC2 — A foreground command with no timeout writes one start marker, returns a running receipt at 120 s and writes one completion marker later. Cursor reads recover the remaining output. (verification: TerminalTools native process test with a controlled wait clock)
- AC3 — Explicit background work returns promptly and survives 120 s without a deadline. Explicit deadlines of 30, 120 and 900 s stop at the original deadline across applicable start and promotion paths. (verification: Terminal Host clock and native cleanup tests)
- AC4 — Exit, Stop, takeover, manual promotion and rejected promotion racing the wait produce one truthful result, no duplicate process and no orphaned turn-owned work. (verification: terminal integration tests)
- AC5 — Retained work survives Agent Stop and reconnect. Task stop, deletion and shutdown clean up the managed process tree. A sibling conversation cannot read or stop it. (verification: Electron lifecycle tests)
- AC6 — Success, nonzero exit, deadline and user stop each update the task and reach the next owning model request once, including immediate completion and replay. An idle session issues no request unless the completion qualifies for the wakeup exception above. User stop never qualifies. (verification: Pi Durable harness request capture and Electron task panel)

## Risks

A stalled task may consume resources until stopped. Keep retained tasks visible and stoppable. A caller that previously waited 900 seconds may now receive a running receipt and must confirm completion before consuming the output file. A model that stays idle learns the outcome only on its next request.
