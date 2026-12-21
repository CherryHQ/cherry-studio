# Agent Note: Inspect user-data SQLite shell access through the command parser

Status: implemented

English | [中文](2026-12-07-user-data-sqlite-guard-command-parser.zh.md)

## Problem

`userDataSqliteGuard` blocks Claude Code and Pi shell commands that name Cherry Studio's own SQLite files. It predates the [structured command policy](../architecture/2026-11-13-command-approval-policy.md) and kept a private hand-written tokenizer after that policy introduced the shared syntax-tree parser. Every Bash and PowerShell command was therefore parsed twice, and the guard's copy decoded both dialects with simplified Bash rules.

Wherever the private decoding differed from the shell, the guard checked a path the shell never opened. A mis-decoded path either missed the SQLite suffix or resolved outside user data, so classification returned safe and the command was allowed:

- PowerShell backtick escapes (`` cherrystudio.sq`lite ``) and doubled single quotes (`'O''Brien'`) kept or dropped characters that PowerShell does not.
- Bash ANSI-C quoting (`$'…\x6cite'`) was neither recognized nor decoded.
- Nested shells (`bash -c 'sqlite3 …'`) became one word that resolved relative to the working directory.

The architecture decision already requires that Bash parsing never be applied to PowerShell text. This guard was the last shell inspector still doing so.

## Decision

The guard's shell branch calls `resolveInvocationCommands(command, dialect)` from the command policy module. The dialect comes from the tool binding: `Bash` and `bash` use Bash, while `PowerShell` and `powershell` use PowerShell. The private tokenizer and its exported `tokenizeShellCommand` are deleted.

Path candidates come from the parsed invocation: each command's words and environment assignments, redirection targets, and heredoc bodies (split on whitespace plus quoted literals). Nested `bash -c`, `powershell -Command`, `eval`, and substitution code is resolved by the shared parser. Commands whose resolved executable is a bundled Python, Node.js, or Bun interpreter also contribute the quoted literals inside their arguments. Path classification (`classifyPath`), home and `file:` URI handling, and the protected-file rules are unchanged.

The parser leaves words containing expansions undecoded. For those, the guard checks the raw word with quotes removed, so literal `$HOME` and `${HOME}` prefixes still resolve. A parser load failure denies the call; command policy already fails closed on the same failure. When analysis is incomplete because of the input-size limit or syntax errors, the raw command still receives a literal scan of quoted strings and separator-split words. That keeps input the parser dropped inside the guard's scope.

The shared parser now decodes environment assignment values (`DB="/a b"` yields `DB=/a b`). The existing consumers read only the raw text and are unaffected.

## Alternatives considered

- Patch the private tokenizer for PowerShell, ANSI-C quoting, and nested shells: this would reimplement grammar the shared parser already covers and leave two parsers to reconcile. The [built-in delete guard](2026-11-05-builtin-delete-guard-command-parsing.md) rejected the same split.
- Deny every command that mentions a SQLite suffix: simple, but it blocks ordinary workspace databases, and the guard documents that ordinary SQLite use outside user data stays available.
- Run the old tokenizer as a fallback beside the parser: it keeps the divergent decoding alive, and the incomplete-analysis literal scan already covers input the parser drops.

## Consequences

- Bash and PowerShell commands are decoded the way the shell executes them. A Windows path written unescaped in Bash is checked as Bash actually passes it, rather than as typed.
- Arguments of unquoted heredoc lines are split on whitespace. A path with spaces must be quoted to be checked, just as sqlite3's `.open` requires.
- Variables other than a literal `$HOME`, globs, `cd`, constructed interpreter paths, and script file contents remain outside the guard. It is still a tool-call policy, not a sandbox.
- `resolveInvocationCommands` also returns `heredocs`, and `CommandWord` is exported from the command policy barrel.

## Verification

- Regression — `pnpm exec vitest run src/main/ai/toolApproval/__tests__/userDataSqliteGuard.test.ts` (60 tests): PowerShell backtick escapes, Bash `$'…'` quoting, and `bash -c` are denied; redirection targets, assignments, heredoc input, and oversized input are denied; both new cases fail against the previous tokenizer.
- Regression — `pnpm exec vitest run src/main/ai/toolApproval/commandPolicy/__tests__/commandParser.test.ts`: quoted assignment values decode to their shell value, and expanded values stay undecoded.
- Regression — command policy, `piApprovalFacts`, `guardRules`, `settingsBuilder`, and `assistantCommandSafety` suites (10 files, 804 tests) pass with the shared parser change.
