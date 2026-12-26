# Agent Note: Drain ACP approval replies on close

Status: implemented

English | [中文](2026-12-09-acp-approval-close-drain.zh.md)

## Problem

An ACP peer can finish a cancelled prompt before reading the outstanding approval reply already written to stdin. Immediate process termination on POSIX can discard that buffered reply.

## Decision

On close, the desktop host ends the ACP peer's stdin and waits up to 150 ms before terminating the POSIX process group. The existing Windows shutdown already includes this wait.

## Alternatives considered

- Await the local write before terminating the group. A completed write can still leave the reply unread in the pipe.

## Consequences

The peer gets time to read the cancellation reply. Cleanup still signals the process group, including when the peer exits after reading EOF. An unresponsive peer can add up to 150 ms to shutdown.

## Verification

- Regression — `connections.test.ts` reproduces the lost reply when a peer pauses for 75 ms after finishing its cancelled prompt. With the fix, the peer records the cancellation reply and all 276 connection tests pass on macOS.
