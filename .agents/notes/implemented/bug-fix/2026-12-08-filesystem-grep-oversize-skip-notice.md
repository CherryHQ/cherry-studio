# Agent Note: Report oversized files skipped by filesystem MCP grep

Status: implemented

English | [中文](2026-12-08-filesystem-grep-oversize-skip-notice.zh.md)

## Problem

The [bounded filesystem MCP grep change](2026-12-07-filesystem-grep-bounded-ripgrep.md) (#26683) added a 50 MiB `--max-filesize` cap. During directory traversal, ripgrep skips files above the cap without a per-file JSON record or stderr, even with `--no-messages` removed. With zero matches it exits 1, and the tool returned a bare `No matches found` (#26757). Passing the same file by explicit path bypassed the cap and still found the match.

## Decision

Directory grep adds `--debug` and parses `rg: DEBUG|ignore::walk|…: ignoring <path>: <N> bytes` through the optional `onStderrLine` hook in `streamRipgrep`. The hook filters debug output from errors. When grep returns a result with observed size skips, it appends one notice after any truncation, timeout, or partial-results notices. The notice gives the observed count and up to five sample paths checked by `validatePath`. The count covers skips observed up to the existing stopping point.

Explicit-file grep and `glob.ts` continue streaming without the hook. The search retains the 50 MiB cap, the 30 s timeout, the 100-match cap, the `--` separator, and existing `validatePath` checks.

## Alternatives considered

- A static disclaimer in the tool description explains the cap but leaves the caller unable to tell whether this search skipped a file.
- A second `rg --files` pass plus bounded `fs.stat` adds approximately 56–153 ms per directory search on this repository on macOS APFS (batched versus serial). The metadata calls are expected to cost more on NTFS. The pass needs its own time or file-count bound.
- Comparing `rg --files` counts with and without the cap takes three ripgrep processes including the search. File changes between listings can produce false positives.
- A Node `readdir`/`stat` walk misses ripgrep's `.gitignore` and glob semantics. The probe falsely counted the repository's gitignored 99 MiB `mise` binary.
- Raising or removing the cap violates the bounded-execution constraint.
- Content-sniffing skipped files and requiring a separate verification process were rejected on simplicity grounds. Reading file contents adds work to a size-only skip. A live Electron chat run adds an external harness and UI orchestration to verify a change confined to the MCP tool's text response.

## Consequences

The notice uses the same traversal as the matches, including its ignore, glob, and symlink rules. The count includes binary files skipped for size, and the notice suggests retrying skipped text files by path. The local probe measured about 4 ms of overhead and 206 KiB of debug output on this repository.

The accepted cost is reliance on ripgrep's undocumented `--debug` log format. Probes confirmed the line on bundled 14.1.1 and Homebrew 15.2.0. Production resolves `mise` shims before the bundled binary. If the resolved version changes the line format, a search with zero matches can silently return the old bare `No matches found`. The real-binary integration block catches this regression for the binary it exercises.

## Verification

- AC1 — `grep MCP real ripgrep integration` in `grep.test.ts` tests the registered MCP tool with a 52,428,801-byte text file. Both directory calls report the skip and possible incompleteness, and the absolute-file call matches line 1.
- Regression — `pnpm exec vitest run --project main --reporter=verbose "$fsdir/__tests__/grep.test.ts" "$fsdir/__tests__/streamRipgrep.test.ts" "$fsdir/__tests__/filesystem.test.ts"` passed 75 tests across three files (`fsdir` is `src/main/ai/mcp/servers/filesystem`). The run covers sample path validation, notice ordering, stderr framing and capping, and existing filesystem behavior.
- Regression — `pnpm exec vitest run --project main --reporter=verbose -t "grep MCP real ripgrep integration" "$fsdir/__tests__/grep.test.ts"` passed all six integration tests with `resources/binaries/darwin-arm64/rg` (`ripgrep 14.1.1 (rev 4649aa9700)`). The block catches debug-format drift and regressions at the exact cap, with small-file matches, with ignore and include rules or symlinks, and with invalid patterns or globs.
- Regression — `pnpm typecheck:node`, `pnpm exec oxlint --deny-warnings`, and `pnpm exec oxfmt --check` passed type, lint, and changed-file formatting checks.

Verification ran on macOS arm64. The registered MCP tool run served as runtime evidence in place of live Electron chat. Native Windows and Linux runs were outside this verification.
