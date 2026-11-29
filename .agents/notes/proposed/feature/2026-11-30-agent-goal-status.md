# Agent Note: Agent Goal Status and Controls

Status: proposed

English | [中文](2026-11-30-agent-goal-status.zh.md)

## Problem

A running goal has no persistent status in the composer. Its latest status can scroll out of view, and a missing command catalog entry can hide its controls. See [#25785](https://github.com/CherryHQ/cherry-studio/issues/25785), [#25901](https://github.com/CherryHQ/cherry-studio/issues/25901), and [#25810](https://github.com/CherryHQ/cherry-studio/issues/25810).

## Proposal

- Show a collapsible status panel above the agent composer. Keep the objective, phase, round count and token use visible when collapsed. Show activation, budget, cost, running background agents and the latest stop reason in the details when available.
- Read a presentation snapshot from the native goal owner and publish it for the selected session and branch. Load existing goals when a saved session opens and refresh the view when native goal facts change. Keep the completed summary until cleared or replaced.
- Route pause, resume, edit, round limit, budget and clear through the existing native `/goal` command. Keep control commands discoverable while the goal runs, and supply their subcommands before the live catalog is ready. Retain existing runtime command availability and permission rules.
- This proposal specifies the status and command affordances described in the [Agent Runtime Goal](2026-10-11-agent-runtime-goal.md) Spec for the desktop. The runtime owns the goal lifecycle and accounting.

## Alternatives considered

- A message-stream notice alone can be useful as history, but scrolls away during unattended execution.
- A separate desktop goal record would need to reconcile runtime updates and restored branches. A read-only projection keeps the same state for the command and the panel.

## Acceptance criteria

- AC1 — A new Pi Durable session suggests all six `/goal` subcommands on first use and keeps the native command available during subsequent goal rounds (verification: renderer and Electron — desktop integration owner)
- AC2 — Command-created and tool-created goals display the objective immediately and update phase, rounds, usage, budget, background work and stop reason with native state changes (verification: runtime tests and Electron — desktop integration owner)
- AC3 — Pause, resume, edit, round limit, budget and clear use the native command, including pause and clear during a running round, while the conversation draft is preserved (verification: renderer and Electron — desktop integration owner)
- AC4 — Switching sessions or branches shows their own goal, reopening restores its saved state, and a completed goal remains visible until cleared or replaced (verification: runtime tests and Electron — desktop integration owner)

## Risks

Runtime updates may arrive while a session changes branch or reconnects. Gate snapshots and commands on the selected native context. Goal usage follows native accounting boundaries, so the panel may update after a round or background result settles.
