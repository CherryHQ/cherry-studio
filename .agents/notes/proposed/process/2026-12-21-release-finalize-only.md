# Agent Note: Resume a validated draft release

Status: proposed

English | [中文](2026-12-21-release-finalize-only.zh.md)

## Problem

Release run 50785389093 uploaded every package and validated the draft before release notes failed. Retrying the old workflow cannot pick up a fix on main.

## Proposal

Allow a fresh finalize-only dispatch on main to finish the current failed all-platform run. Read its target inventories and verify the existing attachments under the release lock. Record the complete inventory for the new run, which owns approval, publication and mirroring.

## Alternatives considered

Rebuilding repeats signing. Publishing by hand skips inventory recording and release checks.

## Acceptance criteria

- AC1 — Recovery skips compilation, packaging and all GitHub asset uploads after a validated upload (verification: unit)
- AC2 — A different source, superseded build, changed tag or incomplete draft cannot be finalized (verification: unit)
- AC3 — Recovery records the new run for approval and sync while retaining the original package references (verification: unit)

## Risks

A newer build may replace identically named attachments. Require the current COS owner and exact SHA, and reject stale requests before writing the draft.
