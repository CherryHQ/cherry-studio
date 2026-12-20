# Agent Note: Revalidate model retries at dispatch

Status: implemented

English | [中文](2026-12-18-model-retry-dispatch.zh.md)

## Problem

A replacement key can change while the model is being built or between tool steps. An unavailable candidate used to end the search, even if a later candidate was valid. Key rotation and model fallback could also bypass a provider's retry instructions. The retry reporter copied provider messages into live status and logs even though those messages can include request data.

## Decision

Keep the existing [dispatch boundary](../architecture/2026-11-28-model-retry.md). Check that the stored entry is still enabled and unchanged during resolution and at activation. Require a matching usage receipt. Skip unusable candidates in order, but do not rotate keys for a pinned tool continuation. Only a local pre-dispatch error can advance past a cached key that became unavailable.

Check a configured fallback's stored key again after any wait, before activating its usage and repair hooks. A stale final replacement can advance to an eligible configured model, but a pinned continuation stops if its credential is unavailable.

Apply the provider's refusal or minimum wait before replay, including request repair and fallback. When later tool steps reuse the exhausted pool's error, they inherit its deadline rather than starting a new wait. A fresh provider failure has its own deadline. Report an HTTP status or a fixed category, leaving the original error chain available to the caller.

## Alternatives considered

Checking only at selection misses changes during a wait. Relying on the library's delay alone misses some fallback paths and caps long waits. Redacting known message fragments cannot cover arbitrary provider text.

## Consequences

Replacement attempts perform extra local reads. A retry may wait longer than a minute. Cancellation still stops the pending attempt. The retry status no longer includes provider explanations; the original call failure remains available to its owner.

## Verification

- Regression — `buildApiKeyFallbackModels.test.ts`: rejects changed entries and mismatched receipts, including changes during asynchronous model construction.
- Regression — `buildFallbackModels.test.ts`: checks disabled, removed and replaced keys, changes during setup and provider authentication without a stored key.
- Regression — `createRetryableWrap.apiKeyFailover.test.ts`: checks delayed dispatch, stale candidates, cancellation, refusal, all three HTTP-date formats and separate deadlines for fresh failures.
- Regression — `createRetryableWrap.test.ts`: checks status-only retry reasons, preservation of the original attempt errors and rejection of a revoked pinned fallback.
