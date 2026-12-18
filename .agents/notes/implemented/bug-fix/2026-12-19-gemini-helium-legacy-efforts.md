# Agent Note: Limit Gemini Helium thinking levels in legacy catalogs

Status: implemented

English | [中文](2026-12-19-gemini-helium-legacy-efforts.zh.md)

## Problem

Clients on catalog streams v2–v4 can parse `xhigh` but some ship with `@ai-sdk/google` 3.0.132. Selecting that level for Gemini Helium causes the SDK to reject the request before it reaches Gemini or Vertex AI.

## Decision

During publication, remove `xhigh` from both the effort control and `supportedEfforts` on the `gemini-helium` model in v2–v4. Keep the `high` default, all five levels in v5 and the separate OpenRouter contract.

## Alternatives considered

Hiding Helium would also remove four usable levels. Raising the minimum app version would interrupt unrelated catalog updates for older clients.

## Consequences

Clients from 2.2.3 through 2.2.8 support `xhigh` but share v4 with older clients. They receive four levels until they upgrade to a client using v5.

## Verification

- Regression — `scripts/__tests__/publishRegistryCatalog.test.ts` reads the emitted model through the frozen v2–v5 readers. Before the fix, both v2 effort lists still contained `xhigh`. Request capture with 2.2.2 reproduced the SDK rejection and confirmed that a saved `xhigh` selection falls back to `high` with the four-level catalog.
