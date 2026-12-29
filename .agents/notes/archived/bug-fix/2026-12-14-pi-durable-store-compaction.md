# Agent Note: Pi Durable store compaction after edits

Status: implemented

English | [中文](2026-12-14-pi-durable-store-compaction.zh.md)

## Problem

Each edit could leave a discarded tool result in a shared SQLite file indefinitely. Whole-file collection protects every surviving claim. Dispatch could also step past the pending assistant's reserved context and resume the discarded branch.

## Decision

Pi Durable honors the edit reservation. After publication or during an orphan sweep, the driver rebuilds a closed, settled schema-v2 store when it can omit records. It bounds an active root only with same-session edit ancestry, valid checkpoints, resolved surviving inputs and no selectable head or trash claim. Fork boundaries and child ownership can extend retention.

The schema-v2 retention analysis and rebuild SQL live in Cherry's local `@earendil-works/pi-durable` patch behind `storage/sqlite/node`, guarded by the expected table and column fingerprint; Cherry maps product claims and owns file publication and cleanup. The driver verifies and fsyncs a fresh file and rechecks eligibility and the product snapshot before changing only the filename atomically. The filename swap is checkpointed before the source file is deleted. Failed publication retains the original; orphaned durable files and sidecars are reclaimed by the periodic sweep after a freshness gate. Rollback leaves prepared forks inert until a safe rebuild.

## Alternatives considered

In-place truncation risks shared history. A zero cutoff loses uncheckpointed inputs. Closing peers interrupts unrelated sessions. The sweep retries deferred work without adding a timer.

## Consequences

Rebuilds need temporary disk space. Retained documents keep their revisions. A pi-durable schema change makes compaction defer until the patch is rebased, and an upstream prune API should replace the patch later. Unreferenced durable files left by a crash or blocked unlink are reclaimed by the periodic orphan-file sweep; repeated sweeps skip unchanged store files until they change. Whole-file collection still handles the last claim disappearing.

## Verification

- Regression — `PiDurableRuntimeConnection.native.test.ts`: checks repeated physical shrinkage, reserved dispatch, restored peers and final purge.
- Regression — `compactDurableStore.test.ts`: checks inherited cutoffs and conservative retention when evidence is incomplete.
- Regression — `PiDurableRuntimeDriver.test.ts`: checks stale snapshots, failed copies, checkpoint-failure retention, orphan-file sweep retry and unchanged-store skips.
