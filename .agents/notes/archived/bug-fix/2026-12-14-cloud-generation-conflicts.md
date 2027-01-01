# Agent Note: Cloud generation conflicts

Status: implemented

English | [中文](2026-12-14-cloud-generation-conflicts.zh.md)

## Problem

The AI SDK retries HTTP 409 by default. A Cherry Cloud generation may already have been accepted, and the model wrapper can independently start a second generation on a fallback.

## Decision

The [provider boundary](../../../../src/main/ai/runtime/aiSdk/params/features/providerErrorBoundary.ts) preserves the 409 and its details but marks it non-retryable for three Cherry-Error-Code values. REQUEST_ALREADY_COMPLETED, REQUEST_IN_PROGRESS and REQUEST_OUTCOME_UNKNOWN also prevent [model fallback](../../../../src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts).

## Alternatives considered

Disabling all 409 retries would affect ordinary conflicts. Retrying under a new identity cannot establish the outcome of the original request.

## Consequences

The caller receives the conflict. Cloud authentication and replay recovery still run inside CherryCloudService. The rule does not inspect free text or infer a nested status from an HTTP 400.

## Verification

- Regression — The [retry tests](../../../../src/main/ai/runtime/aiSdk/retry/__tests__/createRetryableWrap.test.ts) use the OpenAI-compatible SDK with local responses. For each code the streaming wrapper and SDK generation each send one request. An ordinary conflict still recovers.
