# Agent Note: Ask before overwriting existing files outside the workspace

Status: implemented

English | [中文](2026-12-29-outside-workspace-overwrite-approval.zh.md)

## Problem

In auto mode, a command could replace the content of any existing file outside the Agent's workspace without asking, as long as it did not use a spelling that another rule recognizes. A copy or a redirection to an absolute path was enough, and the previous content was lost. The [move rule](2026-12-29-outside-workspace-move-approval.md) left these writes out, because many of them are routine and need their own decision about which locations matter.

## Decision

The [command approval policy](../architecture/2026-11-13-command-approval-policy.md) gains one `ask` rule, `outside-workspace-overwrite`, for every Agent that uses it. It asks when a command would overwrite a file that already exists outside the workspace. Creating a new file does not ask.

- **One path resolver.** The rule follows the shell and its paths with the functions of the move rule. `commandPolicy/overwriteTargets.ts` only reads which files a command writes, and `commandPolicy/outsideWorkspaceOverwrite.ts` decides about their locations.
- **The real target decides.** Existence is checked at the location a path leads to, before the command runs, and never cached. For a directory, every name that the command puts there is checked. When the names are unknown, as with an archive, any existing entry asks.
- **Unknown asks.** A path that only running the command can reveal, a path through a link that the same command makes, and an exhausted step budget all ask.
- **Kept content does not ask.** `>>`, `tee -a`, `cp -n` and similar forms leave the existing content in place. They count only when the option is certain to take effect. Appending can still add unwanted text, but nothing is lost.
- **Two exceptions, by real path.** The system temporary directory and the Agent's own data directory stay automatic. Cherry Studio's own files are not covered by the exceptions: its working files in the temporary directory, which can include a copy of the database during a backup, the profile, and `~/.cherrystudio`. Only the sandbox's per-session temporary directories, which exist for commands, stay automatic there.

The shared resolver now also understands common names that a script makes up or lists, such as `$(mktemp)`, `$(date +%F)`, `$(git rev-parse --show-toplevel)`, and `for` or `while read` loops over `find` and `ls`. Without this, routine work inside the workspace would ask. Files that a lister prints without a path of its own are judged from its directory, which the move rule missed.

## Alternatives considered

- **Ask for every write outside the workspace.** This needs no check of the target, but exporting a new file is a common request and loses nothing.
- **Exempt the whole temporary and application data directories.** This would let a command replace Cherry Studio's settings, databases, other Agents' memories, or a backup in progress.
- **Check paths with a second, simpler matcher.** Two readings of the same path would drift apart, and the simpler one would miss links and directory changes.
- **Contain the shell with an operating-system sandbox.** This remains the only complete answer and a separate boundary.

## Consequences

Some routine commands now ask in auto mode: writing the same outside file again, copying or extracting into an outside folder that is not empty, and writing to a path from an unknown variable or from the output of an arbitrary command. Without a responder, such a command is blocked instead of run.

The rule reads the command, not the programs it starts. A script file, a build task, an alias, a program that chooses its own output file, or a file with a second hard link is not covered. Links that a copy or an archive brings along are not followed, and a path can change between the check and the run. External CLI Agents that use their own permission system do not use this policy. Full Access still skips asks.

## Verification

- Regression — `src/main/ai/toolApproval/commandPolicy/__tests__/outsideWorkspaceOverwrite.test.ts`: every covered form asks in Bash and PowerShell when the target exists outside; new files, kept content, both exceptions and writes inside the workspace stay automatic; Cherry Studio's own files ask.
- Regression — `src/main/ai/toolApproval/commandPolicy/__tests__/outsideWorkspaceMove.test.ts`: the move rule keeps its decisions with the shared resolver.
- Regression — `src/main/ai/runtime/piDurable/piApprovalFacts.test.ts`: an overwrite waits for approval, runs only when approved, and is blocked without a responder.
- Regression — `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`: the hook and the permission callback judge an overwrite from the shell's reported directory.
