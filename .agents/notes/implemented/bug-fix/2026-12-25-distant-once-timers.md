# Agent Note: Schedule distant one-time tasks with bounded timers

Status: implemented

English | [中文](2026-12-25-distant-once-timers.zh.md)

## Problem

A one-time date more than 2,147,483,647 milliseconds away was rejected because Node shortens an overflowing timeout to about one millisecond (#29976).

## Decision

Keep the absolute target as the next run. Arm at most one maximum-length segment at a time and recompute the remaining delay after each intermediate segment.

## Alternatives considered

Removing validation alone would execute distant tasks immediately. Converting the date to a repeating interval would change recurrence and cancellation semantics.

## Consequences

The scheduler replaces the active handle on each segment. Cancellation clears that handle and restart uses the saved target. The interval limit still applies.

## Verification

- Regression — `SchedulerService.test.ts`, `JobManager.schedule.test.ts` and `JobManager.integration.test.ts` cover future dates, cancellation, restart and a single due execution using controlled time.
