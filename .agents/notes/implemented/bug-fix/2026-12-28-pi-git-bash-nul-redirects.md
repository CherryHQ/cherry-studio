# Agent Note: Discard output redirected to NUL in Git Bash on Windows

Status: implemented

English | [中文](2026-12-28-pi-git-bash-nul-redirects.zh.md)

## Problem

In [#28354](https://github.com/CherryHQ/cherry-studio/issues/28354), a Windows user found files named `nul` after running an Agent. Git Bash can create such a file for `> nul`. Ordinary Windows file operations then address the reserved device, making the file hard to remove.

## Decision

On Windows, Pi Durable's Bash `prepare` hook checks output destinations before foreground or background execution. It replaces only a bare, case-insensitive `NUL` destination of `>`, `>>`, `>|`, `&>` or `&>>` with `/dev/null`. Bash syntax tree offsets preserve file descriptors and surrounding text. PowerShell and other platforms keep their existing behavior.

The runtime and approval checks share lazy grammar initialization through `shellGrammar.ts`. Each parse owns its parser and tree. Approval decisions stay separate and still apply to the original command.

## Alternatives considered

Text replacement can corrupt quoted examples, comments and here-documents. Deleting files afterward risks removing a pre-existing file whose origin Cherry Studio cannot establish.

## Consequences

The hook skips commands longer than 65,536 UTF-16 code units. It keeps the whole command unchanged if grammar loading or parsing fails, the tree contains syntax errors or the 200 ms processing budget expires at a progress check. These cases can still produce a literal `nul` file.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/piDurable/piBash.test.ts` exercises the Pi SDK with a test executor. It checks foreground and background commands, Unicode offsets, lookalike filenames and failure handling.
- Regression — In an empty directory on Windows, Git Bash left one zero-byte file after `: > nul` and none after `: > /dev/null`. A separate run with `: >/dev/null 2>&1; : 2>>/dev/null; exit 7` returned 7 and left the directory empty.
