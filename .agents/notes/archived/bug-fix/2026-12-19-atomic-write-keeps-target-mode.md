# Agent Note: Atomic writes keep an existing target's file mode

Status: implemented

English | [中文](2026-12-19-atomic-write-keeps-target-mode.zh.md)

## Problem

Every atomic write opens its temporary file with the caller's `mode` or, when none is given, the umask default, and the rename carries that mode onto the target. The paths that save a user's own external file — the agent right pane's file editor (`FileEditService` path leases), `file.write_if_unchanged` by path and `writeIfUnchangedByPath` — never pass a mode, because the file is not theirs to re-permission. Saving a `0600` file through them rewrote it as `0644`, widening permissions its owner had set. Reproduced on the real UI: a `0600` text file in an agent workspace, edited and auto-saved in the right pane, came back as `0644`.

## Decision

In `prepareAtomicWrite`, when no `mode` is given and the target already exists (POSIX), the temporary file takes the target's current mode, so the rename preserves it. An explicit `mode` still wins: secret-bearing callers keep tightening their files. A new target keeps the umask default. Windows is unchanged, where a mode carries only the read-only bit. The stream variant (`createAtomicWriteStream`, used for backups, diagnostics and entry streams) keeps its contract and is out of scope.

## Alternatives considered

Have each caller stat the target and pass its mode: three call sites duplicate the stat and the next caller forgets. `fchmod` after the rename: the file sits with the wider mode for a window and every write pays a second syscall. Document the current behavior: the app silently widening a user's file permissions is the kind of regression that returns as a security report.

## Consequences

A mode-less atomic write over an existing file costs one extra `stat`. A target replaced between that stat and the rename keeps the stale mode, the same race class as the version check around it. The JSDoc contract now reads: preserve the target's mode unless told otherwise.

## Verification

- Regression — `src/main/utils/file/__tests__/fs.test.ts`: a buffer write and an unchanged-version write over a `0600` target both keep `0600`; the existing default-mode (new file) and explicit-mode (tightening) cases are unchanged.
- Real-app replay — a `0600` text file in a registered agent workspace, opened in the right pane's file editor, edited and auto-saved: `0644` before the change, `0600` after.
