# Agent Note: Enforce read-only shell guard in Claude Code plan mode

Status: implemented

English | [中文](2026-11-29-claude-plan-mode-shell-guard.zh.md)

## Problem

Under `permission_mode = 'plan'`, the Claude Code runtime disabled and denied native file-write tools (`Edit`, `MultiEdit`, `NotebookEdit`, `Write`) and global package installations, but left `Bash` and `PowerShell` unconstrained for arbitrary writes and mutations. Commands such as `printf 'x' | tee ./new-file.txt`, heredoc/output redirections (`>` / `>>`), `cp`, `rm`, `mkdir`, and mutating `git` subcommands passed `CLAUDE_TOOL_GUARD_RULES` with no match and could execute silently whenever the SDK skipped `canUseTool` or user settings auto-allowed shell tools.

## Decision

Add a `shell-plan` deny rule in `CLAUDE_TOOL_GUARD_RULES` (`src/main/ai/runtime/claudeCode/guardRules.ts`) evaluated in both the `PreToolUse` hook and `canUseTool`. When `permissionMode === 'plan'` for `Bash` or `PowerShell`, commands are routed through `isReadOnlyCommand` (`src/main/ai/toolApproval/commandPolicy/readOnlyCommand.ts`), exported from the `commandPolicy` barrel and backed by `resolveInvocationCommands` (extended with parsed `redirections`).

Only invocations whose AST parse is complete and where every resolved command, wrapper, environment assignment, and redirection is provably read-only pass; anything else is denied with `SHELL_PLAN_DENIAL` directing the model to finish its plan and call `ExitPlanMode`.

## Alternatives considered

- Denying `Bash` / `PowerShell` unconditionally in `plan` mode: breaks read-only codebase exploration (`ls`, `cat`, `git status`, `git diff`, `rg`, `find`).
- Maintaining a denylist of write commands (`tee`, `cp`, `mv`, `rm`): bypassable by redirections, inline interpreters, alternate flags (`sort -o`, `sed -i`, `rg --pre`), or unfamiliar binaries.
- Routing mutating commands to interactive approval (`effect: 'ask'`) instead of `deny`: inconsistent with `file-write-plan` and `global-install-plan`, and leaves `PreToolUse` weaker than Pi's read-only `PLAN_BLOCK`.

## Consequences

- Any command outside the read-only allowlist (including scripts executed via `bash`, `python`, or `node`, and unparsed dynamic executables) is denied until the session leaves `plan` mode.
- Both `Bash` and `PowerShell` enforce the same fail-closed boundary across root turns, subagent calls, and `.claude/settings.json` allowlists because `toolGuardHook` runs in `PreToolUse`.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts`: 130 tests pass; all 21 non-read-only `Bash` and `PowerShell` cases under `plan` fail before the fix and return `shell-plan` `deny` after, while 10 read-only exploration commands remain allowed and other permission modes stay unaffected.
- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`: 155 tests pass; verifies both `hooks.PreToolUse` and `canUseTool` deny `printf 'x' | tee ./new-file.txt` in `plan` mode while passing `git status`.
