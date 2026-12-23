# Agent Note: Desktop runtime sharing

Status: proposed

English | [中文](2026-12-23-desktop-runtime-sharing.zh.md)

## Problem

Compatible desktop chats each start a separate CLI process. Per-chat browser credentials, callbacks and interruption must stay independent.

## Proposal

Reuse live Codex and verified OpenCode ACP connections for compatible desktop chats. Scope reuse to a backend, installation, working directory, environment and launch arguments. Keep sensitive per-session launches and unsupported agents isolated. Route callbacks by native ID. Close the transport after the last access.

## Alternatives considered

Global process reuse would mix launch credentials. Sharing raw streams would duplicate readers.

## Acceptance criteria

- AC1 — Compatible launches share while distinct configurations and session credentials stay isolated. (verification: unit)
- AC2 — Route messages and host requests to the correct session. Closing one chat preserves peers and the final release closes the connection. (verification: protocol tests)
- AC3 — Compare process count, startup time and resident memory across isolated and shared runs. (verification: native CLI)

## Risks

One process failure affects all peers. Keep separate leases and retire disconnected entries. Report process measurements as local observations.
