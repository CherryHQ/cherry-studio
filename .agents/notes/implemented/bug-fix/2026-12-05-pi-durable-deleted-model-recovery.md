# Agent Note: Pi Durable recovery after model deletion

Status: implemented

English | [中文](2026-12-05-pi-durable-deleted-model-recovery.zh.md)

## Problem

Deleting a provider cascades to its model rows. Recovery could leave an admitted input and its original reply pending because a provider lookup fails before reaching the model row. Separately, when an interrupted run already committed an answer, its submission finishes as `done` and has no `runFailure` pointer. Rediscovery could then select its queued follow-ups and block a healthy sibling in the same store.

## Decision

Before settling an interrupted run, recovery checks the physical row for the saved full model key. A present row skips settlement. A read error leaves the work pending through the existing recovery error path. Native settlement records its terminal generation task ID in the same transaction for both outcomes. Rediscovery uses that pointer, with a `runFailure.taskId` fallback for older stores. An ordinary run start clears the pointer.

## Alternatives considered

- Treat provider `NOT_FOUND` as proof of deletion. Retirement can produce the same error while the model row still exists.
- Use `runFailure` for both settlement outcomes. A committed answer remains successful and has no unanswered run to expose through that field.

## Consequences

Recovery preserves committed answers and queued follow-ups. A settled root with an unavailable saved model stays eligible for rediscovery when that model becomes available. Healthy sibling roots can resume independently.

## Verification

- Regression — The native fork and sibling test covers a real provider cascade, retirement with a retained model row, and a catalog read error before successful startup recovery.
- Regression — The run metadata test reopens SQLite for both settlement outcomes and verifies queued input identity and order, suppression and rediscovery, the legacy pointer fallback, and a later successful run on the same model.
