# Agent Note: Resume a validated draft release

Status: implemented

English | [中文](2026-12-21-release-finalize-only.zh.md)

## Problem

Release run 50785389093 uploaded every package and validated the draft before release notes failed. Retrying the old workflow cannot pick up a fix on main.

## Decision

Allow a fresh finalize-only dispatch on main to finish the current failed all-platform run. Read its target inventories and verify the existing attachments under the release lock. Record the complete inventory for the new run, which owns approval, publication and mirroring.

## Alternatives considered

Rebuilding repeats signing. Publishing by hand skips inventory recording and release checks.

## Consequences

After a new build claims the draft, the old build cannot resume. Recovery writes its own merged manifest and keeps the original packages under the source run.

## Verification

- AC1 — `release-workflow.test.ts` checks that recovery skips builds and attachment uploads. The source gate also passed a read-only replay against run 50785389093.
- AC2 — `release-workflow.test.ts` and `release-cos.test.py` reject mismatched branches, commits, tags, attachments and draft owners.
- AC3 — `release-cos.test.py` verifies the new run can validate the draft and read the sync inventory while preserving source packages. Workflow tests check approval dependencies. No production publication was attempted.
