# Agent Note: Ask before moving files outside the workspace, judged by where paths lead

Status: implemented

English | [中文](2026-12-29-outside-workspace-move-approval.zh.md)

## Problem

In auto mode, moving or renaming a file outside the Agent's workspace asked for approval only when the command happened to match the `home-path` rule, which recognizes a few spellings of the home directory. The same operation written with an absolute path, `../`, a preceding `cd`, or a symlink inside the workspace ran without asking. The built-in Assistant uses auto mode without a sandbox, so nothing else stopped it.

Two parser gaps widened the same hole. PowerShell comma lists such as `Move-Item a,b dir` were dropped from the analysis while it still counted as complete. The Bash grammar misreads a compound command after `!`, `time` or `coproc` without reporting an error.

## Decision

The [command approval policy](../architecture/2026-11-13-command-approval-policy.md) gains one `ask` rule, `outside-workspace-move`, for every Agent that uses it. Its detector, `commandPolicy/outsideWorkspaceMove.ts`, takes each command that moves, renames or trashes files and resolves every operand to the location it leads to. Source and destination both count. The command stays automatic only when all of them stay inside the workspace.

- **Resolution, not spelling.** Paths are walked component by component on the real file system, following symlinks. Known variables, loop variables, globs and `$(pwd)` are expanded without running anything. A shortened or edited value counts with every result it can have, including an empty one.
- **The shell's directory is tracked.** The parser reports the blocks around each command with their positions, so a `cd` or an assignment counts only where it certainly took effect. When it may not have, every possible directory is checked. Where Bash and zsh differ, both readings are checked. A `cd` through a symlink counts both by name and by real location, because shell options decide which one applies.
- **Unknown means outside.** An unresolved variable, an opaque command substitution, a link created by the same command, or an exhausted step budget asks.
- **Runtime directory.** Claude Code reports the shell's current directory to its hook. The hook and the permission callback use that directory for relative paths and the session workspace as the boundary.
- **No reuse.** A decision about a move depends on the file system, so it is recomputed for each check instead of cached.

A PowerShell comma list is analyzed as separate arguments. A Bash command whose name is a reserved word marks the analysis incomplete, which asks.

## Alternatives considered

- **Add more spellings to `home-path`.** Each new spelling leaves the next one open, and locations outside the home directory stay uncovered.
- **Ask for every move.** Simple and complete, but renaming files inside the workspace is routine work, and constant prompts train users to approve without reading.
- **Contain the shell with an operating-system sandbox.** This is the only complete answer and remains a separate boundary. It changes what every command may do and is not available on all platforms.
- **Cover every write in the same rule.** Copies and redirections to `/tmp`, caches and Agent data directories are routine, so they need their own decision about which locations matter. The [overwrite rule](2026-12-29-outside-workspace-overwrite-approval.md) makes it.

## Consequences

Some harmless commands now ask in auto mode: moves to or from `/tmp` or an Agent's data directory, moves whose path comes from an unknown variable or command output, and relative moves after a `cd` that might fail. Without a responder, such a command is blocked instead of run.

The rule reads the command, not the programs it starts. A script file, a build task, an alias or a program that moves files as a side effect is not covered, and a path can change between the check and the run. External CLI Agents that use their own permission system do not use this policy. Full Access still skips asks.

## Verification

- Regression — `src/main/ai/toolApproval/commandPolicy/__tests__/outsideWorkspaceMove.test.ts`: every way of writing an outside path asks in Bash and PowerShell, uncertain directory changes and assignments ask, and moves inside the workspace and read-only commands stay automatic.
- Regression — `src/main/ai/runtime/piDurable/piApprovalFacts.test.ts`: an outside move waits for approval, runs only when approved, and is blocked without a responder.
- Regression — `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`: the hook and the permission callback judge a relative move from the shell's reported directory.
