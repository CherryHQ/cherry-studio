# Agent Note: Skip transient retries for OpenRouter's daily free-model limit

Status: implemented

English | [中文](2026-12-27-openrouter-daily-quota.zh.md)

## Problem

OpenRouter reports the daily free-model limit as a retryable HTTP 429. Three retries delayed the error by 14 seconds and the chat suggested a short wait ([#30458](https://github.com/CherryHQ/cherry-studio/issues/30458)).

## Decision

Use the same message check for quota diagnosis and the transient retry rule. When HTTP 429 identifies `Rate limit exceeded: free-models-per-day`, skip replaying the request with the same model and key. Keep credential rotation and model fallback eligible.

## Alternatives considered

Disabling all 429 retries would prevent recovery from short bursts. Waiting for the daily reset could hold the turn open for hours.

## Consequences

Other 429 errors retain their retry policy. If OpenRouter changes the message, the new wording will need separate verification.

## Verification

- Regression — `createRetryableWrap.test.ts` checks one streaming attempt and successful model fallback. `errorCategory.test.ts` distinguishes daily exhaustion from per-minute throttling.
