# Agent Note: Keep saved XiuAI endpoints on the current origin

Status: implemented

English | [中文](2026-12-20-xiuai-endpoint-origin.zh.md)

## Problem

Changing the default protocol or moving its host can leave a saved model pointing at an earlier XiuAI catalog origin. Both manual choices and discovery populate `endpointTypes`. Existing rows can skip discovery when settings change.

## Decision

For XiuAI and its clones, compare the configured endpoint with the effective default by HTTP(S) scheme, hostname and port. Keep a declared, configured caller preference on that origin, then the saved first choice on that origin. Otherwise use the current default. A missing chat adapter cannot borrow another adapter's address.

If the selected default has no usable address, discovery and chat stop before using credentials. Without a selected default, the configured chat URLs must share an origin before the first available one can be used. The SDK also rejects a previously resolved chat URL that no longer matches the configuration.

## Alternatives considered

Refreshing every model would overwrite manual choices. Always preferring the default would also discard same-origin preferences. Checking the catalog alone leaves stored rows unchecked.

## Consequences

Different paths and explicit default ports preserve a choice. A manually selected endpoint on a different origin loses priority just like a discovered one. The fallback does not update saved capabilities or establish model support. A missing or invalid effective base URL stops resolution.

## Verification

- Regression — `src/main/ai/provider/__tests__/listModels.test.ts` checks saved and newly discovered routes and captures the SDK request URL after each origin change.
