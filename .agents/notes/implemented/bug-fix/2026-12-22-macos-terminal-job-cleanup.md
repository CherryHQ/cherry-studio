# Agent Note: Confirm terminal cleanup and restore execution capacity

Status: implemented

English | [中文](2026-12-22-macos-terminal-job-cleanup.zh.md)

## Problem

In #29618 a shell with job control can exit while another process group in its session keeps running. Retrying a signal to the root group leaves that job alive. Four such pipes exhaust the conversation limit.

## Decision

On macOS and Linux, explicit user close, task stop and terminal close authorize the supervisor to stop remaining session members during force termination. This intent survives a concurrent root exit. The supervisor obtains a Mach audit token on macOS or a pidfd on Linux, rechecks session membership and signals the identified task. Only an empty scan and helper closure confirm cleanup.

Observation can fail while the original Host can still seal its resources. Main asks it once for final cleanup evidence before retirement. This works across platforms. The 5.5-second budget covers the five-second cleanup window and IPC. A confirmed resource releases only its own lease, preserving the command outcome already known to Main.

All helpers reserve exit 72 for failures before connection and child creation. On Windows, if Job assignment fails, it terminates the suspended child and waits for its handle to signal before reporting `no_child`. After the final event it half-closes the socket and drains concurrent stop requests for up to one second to reduce the risk of losing the event during Winsock cleanup. A timeout alone never confirms cleanup.

## Alternatives considered

Reusing a saved PID risks targeting a different process. Expiring the lease would expose files still in use. Automatically stopping every job on shell exit would change background command behavior.

## Consequences

Natural shell exit retains the existing policy. A job with no verifiable identity, including on Linux without pidfd support, keeps its slot and workspace protection until cleanup is confirmed. If the Host cannot reply, the current run retains unresolved leases. There is no separate recovery channel.

## Verification

- Regression — `TerminalService.native.test.ts` fills four pipe slots with independent jobs and checks that retry restores admission without releasing siblings.
- Regression — `TerminalHost.native.test.ts` exercises real job control and denied identity lookup. `terminalCleanupModel.test.ts` checks a bounded model of stop intent, identity and empty-scope evidence.
- Regression — A forced observation failure in `TerminalService.native.test.ts` covers restored capacity, partial replies, stale identity, missing confirmation and timeout.
- Regression — `ManagedProcess.native.test.ts` exercises short Windows pipe and ConPTY commands racing stop requests, plus failed connection, process creation and Job assignment.
- Regression — `ManagedProcess.native.test.ts` covers explicit closure of an interactive POSIX PTY with a background job and release after a connection failure before fork.
