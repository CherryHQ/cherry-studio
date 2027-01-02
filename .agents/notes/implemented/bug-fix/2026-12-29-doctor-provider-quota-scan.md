# Agent Note: Share quota exhaustion wording with the provider payment scan rule

Status: implemented

English | [中文](2026-12-29-doctor-provider-quota-scan.zh.md)

## Problem

Doctor's `provider-payment-required` log scan rule kept its own copy of the Chinese quota wording, which only included `余额不足`. The shared error classifier already recognizes `额度不足` and `预扣费额度失败` with rate-limit precedence ([#23594](https://github.com/CherryHQ/cherry-studio/pull/23594), [#30293](https://github.com/CherryHQ/cherry-studio/pull/30293)), and native diagnostics classify plain-Error 403 quota rejections as provider failures ([#30645](https://github.com/CherryHQ/cherry-studio/pull/30645)). A QA log line from [#30757](https://github.com/CherryHQ/cherry-studio/issues/30757) therefore had a quota diagnosis in the app but produced only the generic `chat-stream-error` finding in Doctor.

## Decision

Scan rule anchors accept a predicate in addition to a regular expression. The `provider-payment-required` rule uses one predicate that matches an explicit 402/payment-required marker or delegates quota wording to the shared `isQuotaExhaustionMessage` classifier. The registry validates stateful `g`/`y` flags on regular-expression anchors only. The renderer classification path is unchanged and is pinned by a regression test for the serialized plain-Error 403 payload from the issue.

## Alternatives considered

- Adding `额度不足` to the scan rule's regular expression fixes the reported line but keeps a second phrase list that drifts from the classifier and drops rate-limit precedence.
- Moving quota classification into the main process would duplicate a contract already shared by renderer and main code and require moving its existing tests.
- Matching quota wording without the shared rate-limit exclusion would flag throttle messages that contain the same characters.

## Consequences

Doctor attributes Chinese quota rejection log lines to the provider payment rule, and future wording changes classified by `isQuotaExhaustionMessage` apply to both UI diagnosis and log scanning. Predicate anchors run arbitrary synchronous code, so rules using them must stay deterministic and cheap to test against each log record. Rule definitions remain internal to the diagnostics scan package.

## Verification

- Regression — `src/main/services/diagnostics/scan/__tests__`: the recorded Chinese quota log line yields `provider-payment-required`; a rate-limit wording line with `额度不足` stays excluded; predicate anchors are accepted and empty anchor lists are still rejected.
- Regression — `src/renderer/utils/__tests__/errorClassifier.test.ts`: a serialized plain-Error 403 `用户额度不足` payload routes to `error.diagnosis.quota` for `cherryin`.
- `vitest` runs for the diagnostics service, shared error-category, and renderer classifier suites pass; Oxlint, Oxfmt, and the renderer/main typechecks pass.
