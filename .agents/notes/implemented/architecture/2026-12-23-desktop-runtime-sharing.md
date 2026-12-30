# Agent Note: Desktop runtime sharing

Status: implemented

English | [中文](2026-12-23-desktop-runtime-sharing.zh.md)

## Problem

Compatible desktop chats each start a separate CLI process. Per-chat browser credentials, callbacks and interruption must stay independent.

## Decision

Reuse live Codex and verified ACP connections for compatible desktop chats. Scope reuse to a backend, installation, working directory, environment and launch arguments. Keep sensitive per-session launches and unsupported agents isolated. Route callbacks by native ID. Close the transport after the last access (compatible shared ACP pools keep a 120 s idle linger window, see [ACP capability cache, lightweight prewarming, and transient startup status](2026-12-28-acp-startup-cache-prewarm-and-status.md)).

## Alternatives considered

Global process reuse would mix launch credentials. Sharing raw streams would duplicate readers.

## Consequences

A process failure affects all peers. Retire disconnected entries immediately. Codex scopes browser credentials to the thread. After using thread MCP, the desktop only restores on the same server if it reports the thread is unloaded. OpenCode browser sessions stay isolated because OpenCode 2.4.5 routes same-name MCP tools across sessions in one directory. Copilot, Goose, Kimi, MiniMax, Qwen, Antigravity and Mistral Vibe support session-specific MCP servers. Distinct browser server names prevent automatic aliases in Antigravity and failed calls to the first server in Vibe. ACP presets without a sharing declaration keep dedicated processes.

## Verification

- AC1 — Desktop tests verify one handshake per compatible preset (Codex and seven ACP agents) with distinct browser credentials and a disabled chat. Different environments and browser-enabled OpenCode chats require separate handshakes.
- AC2 — All eight shared ACP presets reuse tool call IDs across sessions to test approvals, output and cancellation. OpenCode also covers replacement after disconnect. Codex session tests cover native thread routing.
- AC3 — Start two native sessions sequentially through desktop hosts in temporary homes, three trials per mode. Median process tree RSS fell from 895 to 437 MiB for OpenCode and 214 to 123 MiB for Codex. Median startup fell from 1153 to 647 ms and 106 to 80 ms respectively. No model prompts were sent.
