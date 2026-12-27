# Agent Note: Synchronize reference snapshots from the website

Status: implemented

English | [中文](2026-12-17-website-reference-snapshots.zh.md)

## Problem

When desktop merges a generated reference snapshot and the website generator publishes a newer snapshot before the two repositories converge, the shared baseline still contains the earlier snapshot. The next run treats the two generations as concurrent edits and blocks unrelated documentation changes.

## Decision

The website generators own the Markdown files directly in the model rankings and model information directories in both locales. Synchronization takes those pages from the current website revision. The remaining paths use the shared baseline and retain the Git three-way merge.

## Alternatives considered

Aligning the snapshots manually through a desktop PR would unblock one batch. The next website refresh could restore the same conflict before the shared baseline advances.

## Consequences

Desktop receives current snapshots through the existing reviewed synchronization PR. Change the website generators to edit these pages. Both repositories still need equal mapped trees before advancing the checkpoint.

## Verification

- Regression — `scripts/websiteDocs/content.test.ts`: Checks newer snapshots, additions and deletions in both languages while preserving independent documentation and assets.
