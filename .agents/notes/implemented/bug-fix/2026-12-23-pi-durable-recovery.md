# Agent Note: Recover Pi Durable hosts from live work

Status: implemented

English | [中文](2026-12-23-pi-durable-recovery.zh.md)

## Problem

After a failed generation, a steer or follow-up may stay queued until the next input. Treating that queue as execution restored stale settings on every reconnect and blocked backup drainage. Opening every historical child also recreated writers for finished archives on each attempt.

## Decision

Only live tasks pin execution settings. The desktop resumes tasks, placed inputs, behavior and archive work. It reconciles pending projections separately. A write drain joins native tasks and tracked operations while full settlement still waits for submissions. Initial snapshots retain child origins and ownership. Recovery opens required writers before scheduling, and new input opens an archived child on demand.

## Alternatives considered

A retry limit bounds failed attempts but leaves the settings mismatch intact. Enumerating queue modes misses mixed queues. Ignoring all children would lose pending archive writes.

## Consequences

Idle queues survive restart without forcing host creation. Archive recovery depends on the durable index and the legacy inventory scan. Later snapshots can still discover children missed during live observation.

## Verification

- Regression — `followups.test.ts`: Mixed queued inputs survive reopen without requiring execution.
- Regression — `PiDurableRuntimeConnection.native.test.ts`: A model switch converges after quota failure, backup drainage preserves queued input, and archived children open for continuation.
