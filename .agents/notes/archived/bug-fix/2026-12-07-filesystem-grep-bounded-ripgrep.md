# Agent Note: Bound filesystem MCP grep to ripgrep

Status: implemented

English | [中文](2026-12-07-filesystem-grep-bounded-ripgrep.zh.md)

## Problem

The built-in filesystem MCP `grep` tool accepted ripgrep results only for exit codes 0 and 1. ripgrep exits 2 whenever any path errors, even after printing valid matches, so one unreadable directory discarded the results and started an in-process search. That fallback walked the whole tree serially, read every file whole, matched with a backtracking JavaScript `RegExp` in the Electron main process, and had no timeout. `runRipgrep` also buffered all of ripgrep's stdout, so `grep` and `glob` held the full output in memory before keeping the first 100 results.

## Decision

`grep` and `glob` read ripgrep's stdout line by line through `streamRipgrep`, stop once one result past the limit arrives, and kill ripgrep at that point or after 30 seconds. `grep` never searches in-process. Exit 2 with any stdout is a partial result with a notice, because a search that ran always prints a summary record; exit 2 with no stdout returns ripgrep's stderr as the error. `grep` passes `--engine auto` so look-around and backreferences run through PCRE2, `--no-messages` to keep per-path errors off stderr, and `--max-filesize` equal to the `read` tool's 50 MB cap.

## Alternatives considered

- Keeping the in-process fallback for exit 2 or a missing binary leaves catastrophic backtracking able to freeze the main process. ripgrep ships with the app, and `glob` and `kb_read` already have no fallback.
- Capping ripgrep's stdout by bytes stops ripgrep only after it has searched far past 100 matches, and can return fewer valid matches than exist when symlink-escape or binary filtering drops earlier records.
- Treating exit 2 as an error, as Gemini CLI does, loses every match whenever any path is unreadable.

## Consequences

Normal searches return the same results. A binary that cannot start makes `grep` fail instead of degrading. A matching line inside a file under 50 MB is still held whole while it is parsed. `runRipgrep`, used by `kb_read`, keeps buffering because `kb_read` counts every match. Windows was not run locally.

## Verification

- Regression — `src/main/ai/mcp/servers/filesystem/__tests__/grep.test.ts`: partial results on exit 2, ripgrep's error on a rejected pattern, failures for a missing binary and malformed output, reading stops after the 101st match, partial results on timeout.
- Regression — `src/main/ai/mcp/servers/filesystem/__tests__/streamRipgrep.test.ts`: early exit and timeout kill the child, a half-written line after the timeout kill is dropped, stderr is capped, a missing binary reports `started: false`.
- Runtime probe against the bundled ripgrep 14.1.1 on macOS: an unreadable subdirectory still returns matches, `(?<=foo)bar` matches through PCRE2, 2,000,000 matching lines return 100 matches in about 0.9 s, and `(` returns ripgrep's compile error.
