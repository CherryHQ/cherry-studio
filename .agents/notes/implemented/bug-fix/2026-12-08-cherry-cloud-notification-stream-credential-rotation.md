# Agent Note: Reopen the CN notification stream when Cherry Cloud credentials rotate

Status: implemented

English | [中文](2026-12-08-cherry-cloud-notification-stream-credential-rotation.zh.md)

## Problem

The China edition's notification stream keeps the access token it used to connect. A short-lived signed request can commit a replacement token while that stream remains open. Credential rotation keeps the same account and scope, so status listeners leave the stream alone. If no signed request occurs, access-token refresh is lazy and SSE heartbeats can keep the stream open beyond the token's expiry. Both paths can produce an `AUTH_REQUIRED` SSE frame while chat requests are succeeding.

## Decision

`CherryCloudService` emits a main-process credential event after it persists and installs a refreshed session and schedules session expiry. The notification service starts listening after a successful handshake with a body. It uses one connection-local timer at the existing access-token refresh deadline and reopens on a same-scope rotation whose new deadline is in the future. A token already inside the refresh skew uses normal stream recovery, which prevents repeated reconnects driven by the account refresh on `ready`.

A planned reopen fails the stream reader and leaves a running handler on its original connection until it finishes. The next iteration catches up from the last committed cursor. This preserves the completion and cancellation rules in [AC4 of the Cherry Cloud ownership Spec](../../proposed/architecture/2026-11-08-cherry-cloud-ownership-convergence.md#acceptance-criteria).

## Alternatives considered

- Wait for SSE errors only. This leaves both the rotated-token window and idle expiry in place. The frame contains a code with insufficient information to distinguish rotation from expiry or revocation.
- Infer rotation from a credential snapshot or revision as a fallback. The committed event already identifies successful rotation and the deadline already drives expiry handling. Snapshot comparison would introduce another source of state and could route a genuine server rejection through the immediate reopen path.

## Consequences

- Planned reopens preserve the active flag, deduplication IDs, and cursor. Missed notifications are recorded silently. A live notification whose account refresh succeeds still announces once and commits its cursor before catch-up.
- Failed or superseded credential refreshes emit no event. Sign-out and scope changes still cancel the connection immediately, and a failed notification refresh leaves its cursor retryable.
- SSE error frames still warn and back off. An authoritative HTTP refusal can clear the session and show the existing sign-out notice. Routine rotation leaves renderer status and receipt revisions alone.

## Verification

- Regression — `CherryCloudService.test.ts`: verifies the refresh deadline, one event after a committed rotation, and no event on refresh failure, supersession, or sign-out.
- Regression — `CherryCloudNotificationService.test.ts`: runs both services with `net.fetch` mocked and checks active rotation, idle pre-expiry reopening, short-lived tokens, in-flight notification settlement and cancellation, and SSE refusals followed by authoritative HTTP refusal.
