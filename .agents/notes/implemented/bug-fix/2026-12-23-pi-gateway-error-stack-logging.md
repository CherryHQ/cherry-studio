# Agent Note: Pi gateway stream failures keep their cause stack in the log

Status: implemented

English | [中文](2026-12-23-pi-gateway-error-stack-logging.zh.md)

## Problem

Issue #27853 reported a Work turn failing with `Cannot read properties of undefined (reading 'replace')` in the removed legacy `PiRuntimeConnection.finishPromptRun`. QA showed the reported stack frames were where Cherry re-wrapped the pi SDK's `errorMessage`, not the throw site, and could not reproduce the original throw. The successor path has the same information loss: the stream attempt in [gatewayModelBinding.ts](../../../../src/main/ai/runtime/piDurable/gatewayModelBinding.ts) converts any escaping throw (address resolution, replay preparation, transport creation, stream iteration) into an assistant error message containing only `cause.message`, discarding the stack. A future upstream or provider-side TypeError would again be undiagnosable from `app.log`.

## Decision

When a gateway model request attempt throws unexpectedly, log the cause once at error level (`Pi gateway model request failed`, with `modelId`) before converting it to the assistant error message. `LoggerService` sanitizes `Error` values, so the logged stack is secret-redacted and bounded. Aborted attempts are not logged. Deliberate `ToolContinuationRouteError` failures are also excluded: they already carry a designed user-facing message and recur with an identical stack whenever a replay route is unavailable.

Turn behavior is unchanged: the assistant message, usage attribution, and next-turn recovery are exactly as before. On current `main`, a thrown provider `TypeError` already ends the turn as a `model_error` and accepts the next input.

## Alternatives considered

Patching the legacy `finishPromptRun` is impossible because PR #26394 removed that runtime; its successor is Pi Durable. Logging inside the durable package's `meteredModels` wrapper was rejected because quota and session failures there are expected domain errors, and in the production chain the gateway attempt is the inner boundary where unexpected throws escape. Matching on the `'replace'` message text was rejected as fragile; the cause object is logged whatever it is.

## Consequences

Unexpected gateway attempt failures now leave one error log line with the full (sanitized) stack per failed attempt, making the next #27853-shaped report diagnosable from `app.log` alone. Expected provider HTTP errors converted by pi into error events do not reach this catch and are not newly logged. If the original #27853 throw recurs on the latest release, the log will name its real throw site instead of the wrapping frame.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts`: `logs the cause stack when a gateway model request cannot start (#27853)` fails on the baseline (no error log) and passes with the fix (error log carries the `resolveGatewayModelAddress` stack).
- Regression — `pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts`: `does not stack-log a deliberate tool continuation route error (#27853)` checks the route-unavailable failure stays unlogged at error level.
- Regression — `pnpm test:main src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts -t "thrown provider TypeError"`: a turn whose provider throws the reported TypeError ends as `model_error` and the next input completes.
