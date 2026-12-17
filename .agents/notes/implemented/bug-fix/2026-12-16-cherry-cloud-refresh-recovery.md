# Agent Note: Recover a Cherry Cloud token refresh whose response was lost

Status: implemented

English | [中文](2026-12-16-cherry-cloud-refresh-recovery.zh.md)

## Problem

Cherry Cloud rotates the refresh token when it commits a refresh. When the response is lost, the desktop keeps the consumed token. A connection that drops behind a local proxy can cause Chromium or the proxy to resend the same signed request. Cloud then answers the copy with `409 REQUEST_REPLAYED`. The desktop tried a refresh once and surfaced the failure. Model availability checks failed, scheduled Agent tasks paused after three such failures, and the next refresh with the consumed token got `401 AUTH_REQUIRED`, which signed the user out.

## Decision

Cloud keeps a committed rotation recoverable for 60 seconds. A refresh that carries the old token with a new `Cherry-Request-ID`, timestamp and signature receives the same rotated token set. `refreshSession` retries `409 REQUEST_REPLAYED`, 5xx, Chromium `net::ERR_*`, fetch `TypeError` and timeout failures with bounded backoff inside that window. Each attempt's timeout is capped by the remaining window. The old token stays stored until a new token set is persisted, and other refusals keep their single attempt. Service stop ends the backoff. Each failed attempt logs its request ID, status and `Cherry-Error-Code`, and sign-outs log their reason.

## Alternatives considered

Cloud could answer a repeated `Cherry-Request-ID` with the original token set. Cloud declined because that weakens device-signature replay protection and requires caching tokens by request ID. Retrying only on `409` would leave transport failures and timeouts, which can follow a committed rotation just as well, to sign the user out once the window passes.

## Consequences

A refresh can wait up to about 60 seconds while Cloud or the network is failing, instead of failing at once. Callers still stop at their own deadlines and the refresh continues in the background. Releases before this fix still lose the session after a lost refresh response.

## Verification

- Regression — `CherryCloudService.test.ts` "recovers a rotation whose refresh response was lost": 409, 503, `net::ERR_CONNECTION_CLOSED`, `TypeError` and timeout each recover with the same refresh token and a new request ID.
- Regression — `CherryCloudService.test.ts` "stops recovering a lost refresh at the end of the recovery window" and "does not retry a lost refresh after the service stops": the window and service stop bound the retries.
