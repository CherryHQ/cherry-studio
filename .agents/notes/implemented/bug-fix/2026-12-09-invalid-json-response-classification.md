# Agent Note: Preserve explicit invalid JSON response diagnosis

Status: implemented

English | [中文](2026-12-09-invalid-json-response-classification.zh.md)

## Problem

The HTTP 400 classifier excluded every message containing `Invalid JSON payload received` from response-parse errors. That also hid the response diagnosis when a provider explicitly prefixed the same wording with `Invalid JSON response` ([#26779](https://github.com/CherryHQ/cherry-studio/issues/26779)).

## Decision

Treat an explicit `Invalid JSON response` phrase as a parse error. Keep the existing exclusion for generic `Invalid JSON payload received` messages so provider field-validation rejections remain bad requests.

## Alternatives considered

- Removing the payload exclusion would misclassify Google field-validation rejections as response parsing failures and lose their request-settings guidance.
- Classifying all `Invalid JSON payload received` messages as parse errors has the same false positive.

## Consequences

Explicitly identified invalid upstream responses receive response-parse guidance. Provider field-validation errors retain their HTTP 400 request-error guidance; other error wording keeps its existing classification.

## Verification

- Regression — `src/shared/utils/__tests__/errorCategory.test.ts`: the issue's HTTP 400 response wording classifies as `parse`, while Google field-validation cases remain `bad_request`.
- The shared error-category test file passes (289 tests); `pnpm build`, scoped Oxlint, and Oxfmt checks pass.
