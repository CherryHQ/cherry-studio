# Agent Note: Desktop access to remote Agents

Status: proposed

English | [中文](2026-12-28-desktop-remote-agent-connect.zh.md)

## Problem

A laptop user needs the workstation's Agent history and running tools without copying projects or streaming a screen.

## Proposal

Copy the existing invitation JSON. The client main process pins the host identity over Direct or Relay and requests Agent access. Store the independent client key and grants together using safeStorage or a private file. Keep session projections in memory and rebuild from checkpoints after reconnect. The host owns commands, approvals and files.

## Alternatives considered

Replicating sessions into SQLite creates competing writers. Screen sharing exposes unrelated applications.

## Acceptance criteria

- AC1 — A desktop can pair, restart and reconnect via Direct or Relay while rejecting a different host key (verification: unit)
- AC2 — Users can switch computers, create sessions, upload, send, approve and cancel while retaining remote history (verification: renderer)
- AC3 — Dropped streams recover without duplicating commands or writing client Agent rows (verification: unit)

## Risks

Clipboard history can retain invitation secrets. Compare codes before approval. File permissions alone offer weaker protection when the keychain is unavailable.
