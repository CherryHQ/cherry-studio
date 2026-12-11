# Agent Note: Split grep include globs around escapes

Status: implemented

English | [中文](2026-12-12-grep-include-escaped-glob-split.zh.md)

## Problem

Grep's `include` is a comma-separated list of globs. `splitIncludePatterns()` tracked brace depth and character classes but ignored backslashes. It treated escaped `\{` and `\[` as opening delimiters, swallowed the next separator, and passed the entire list as one `--glob`. Valid searches returned `No matches found`.

In #27282, separate `--glob` arguments for `literal\{.ts, *.md` matched `literal{.ts` and `match.md`, and separate arguments for `literal\[.ts, *.md` matched `literal[.ts` and `match.md`. Passing either list as a single glob matched nothing.

## Decision

Outside a character class, a backslash makes the splitter skip structural checks on the next character. Each glob retains its original escapes when passed to ripgrep. Inside a character class, backslashes remain literal. The repository pins ripgrep 14.1.1, whose `--glob` path (`OverrideBuilder::add()` → `GitignoreBuilder::add_line()`) sets `backslash_escape(true)` unconditionally, so the splitter uses the same rule on every platform.

## Alternatives considered

- Gate the fix on `process.platform !== 'win32'`. Windows would keep missing matches even though ripgrep applies the same escape rule there.
- Split on every comma. That would discard the brace-group and character-class semantics established in #27059.
- Add a third-party glob splitter. The extra dependency is unnecessary for this parsing rule.

## Consequences

Escaped characters outside classes are excluded from structural parsing. A lone trailing `\` reaches ripgrep unchanged and ripgrep reports the error. Backslash-free inputs retain their existing handling of brace groups, nested groups, character classes, and empty segments.

## Verification

- Regression — `pnpm test:main src/main/ai/mcp/servers/filesystem/__tests__/grep.test.ts` passed 22/22 tests, including real ripgrep coverage. Added cases cover `literal\{.ts, *.md`, `literal\[.ts, *.md`, `a\,b.ts, *.md`, `[a\], *.md`, and the real ripgrep match sets for the brace and bracket inputs. The 17 existing tests retain their original assertions.
