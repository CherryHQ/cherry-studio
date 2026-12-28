# Agent Note: Save plugin workspace settings with the project dialog

Status: implemented

English | [中文](2026-12-25-workspace-settings-save.zh.md)

## Problem

Changing the Git default wrote to storage immediately. Cancel discarded a rename but changed where the next task ran (#30046).

## Decision

A dirty contribution registers a save callback with the dialog. The Git plugin keeps a local draft and unregisters on cleanup or when the selection returns to its original value. The dialog saves changed project fields first, then calls the registered callbacks.

## Alternatives considered

Writing on selection and rolling back on Cancel would expose the temporary mode to new sessions and could overwrite another edit.

## Consequences

A plugin change alone enables Save. A failed Git write keeps the draft available for retry. Project fields already saved remain persisted because the two stores have separate write operations.

## Verification

- Regression — `GitProjectSettings.test.tsx` covers cancel and save in both directions. `WorkspaceEditDialog.test.tsx` verifies retry after a plugin-only save fails.
