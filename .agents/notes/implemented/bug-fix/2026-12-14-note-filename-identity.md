# Agent Note: Note filename identity

Status: implemented

English | [中文](2026-12-14-note-filename-identity.zh.md)

## Problem

[Issue #27271](https://github.com/CherryHQ/cherry-studio/issues/27271) reports a duplicate-name warning when a user enters the current filename. Rebuilding a lowercase suffix can hide a genuine collision between `Existing.md` and `Existing.MD` on case-sensitive volumes.

## Decision

[NotesService](../../../../src/renderer/services/NotesService.ts) accepts the exact displayed title or filename unchanged. For a change to suffix casing alone, [the file handler](../../../../src/main/ipc/handlers/file.ts) checks the literal basename against the parent directory entries. A separate entry blocks the rename. A failed read propagates to the caller.

## Alternatives considered

A path existence check can match the source on case-insensitive volumes. File search can omit ignored files and symbolic links. Resolving links can conflate two distinct entries.

## Consequences

A suffix alias requires one directory read. This check never moves a file. Other renames retain the filename guard and normal mutation flow.

## Verification

- Regression — [Renderer tests](../../../../src/renderer/services/__tests__/NotesService.test.ts) cover both collision directions, single-file aliases and read failure. [Handler tests](../../../../src/main/ipc/handlers/__tests__/file.test.ts) exercise exact spelling, an ignore rule and a link in a real temporary directory.
