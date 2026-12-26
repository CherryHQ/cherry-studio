# Agent Note: Agent Goal Status and Controls

Status: implemented

English | [中文](2026-11-30-agent-goal-status.zh.md)

## Problem

A running goal had no persistent status in the composer. Its latest status could scroll out of view. An incomplete command catalog could hide controls, and a first-session editor could initialize before the catalog arrived. See [#25785](https://github.com/CherryHQ/cherry-studio/issues/25785), [#25901](https://github.com/CherryHQ/cherry-studio/issues/25901), and [#25810](https://github.com/CherryHQ/cherry-studio/issues/25810).

## Decision

- A harness declares status support on its native `/goal` descriptor. Pi, Pi Durable and goal-enabled Codex sessions show the objective and phase in a single row above the input. The native `/goal` command provides the details each harness reports.
- The native runtime projects committed goal facts for the selected session and branch. Pi and Pi Durable read committed history. Codex reads goal state when it opens or resumes a thread and follows the native status notifications. A completed goal on the selected branch stays visible across idle teardown, until cleared or replaced.
- Pause, resume and clear invoke native `/goal` commands and preserve the message draft. Resume appears when the runtime reports eligibility. The editor enables command completion at initialization. Pi catalogs retain the native goal descriptor and its six subcommands when a catalog arrives without them.
- This note covers the desktop status and command affordances in the [Agent Runtime Goal](../../proposed/feature/2026-10-11-agent-runtime-goal.md) Spec. The runtime owns goal transitions and accounting.

## Alternatives considered

- A notice in the message stream provides a history entry, which scrolls away during unattended execution.
- A separate desktop goal record would need to reconcile runtime updates and restored branches. The panel and commands derive state from the same native history.

## Consequences

Restoration retains the native objective and progress. Pi and Pi Durable require an explicit resume to reactivate continuation after a cold restore. Codex applies pause, resume and clear through its native goal requests, including during an active turn.

## Verification

- AC1 — The focused AgentComposer and ComposerSurface tests cover delayed and incomplete catalogs. Electron with a local mock provider showed all six suggestions on first use and during the second goal round.
- AC2 — The Agent Behavior goal fixture tests verified command creation, tool creation, admitted rounds, attributed usage, background work and stop reasons. Electron showed the command-created goal and phase changes.
- AC3 — Electron with a local mock provider verified that pause, resume and clear preserve the message draft and that `/goal` completion offers edit, rounds and budget. The status bar test covers hiding Resume when the runtime reports that the goal cannot resume.
- AC4 — The Durable relations test opens an older SQLite store read-only and checks isolation between native branches. The runtime projection test verifies that an idle connection can close while the completed goal and its controls stay visible. Electron verified goal restoration at process restart and isolation across selected sessions.

The Codex protocol tests cover the initial snapshot, native updates, foreign thread isolation and pause, resume and clear during a turn.
