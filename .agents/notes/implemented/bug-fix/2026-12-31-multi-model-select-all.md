# Agent Note: Select all checkable model replies

Status: implemented

English | [中文](2026-12-31-multi-model-select-all.zh.md)

## Problem

Select All used the active context branch as a proxy for visibility. It skipped checkable replies in side-by-side layouts and could select a hidden reply after the user browsed another model in a folded group.

## Decision

The selection controller uses the same message groups, effective layouts and folded reply preference as the list. A folded group contributes the browsed reply while its saved context branch still matches. Other layouts contribute every checkable reply.

## Alternatives considered

Selecting every sibling includes hidden answers. Reading mounted checkboxes misses virtualized rows.

## Consequences

The count and batch actions cover the same replies as manually ticking each available checkbox. Changing the selection leaves the conversation context unchanged.

## Verification

- Regression — `useMessageSelectionController.test.tsx` checks the selected IDs, the partial state after unticking a reply, and mixed layouts with a browsed folded answer.
