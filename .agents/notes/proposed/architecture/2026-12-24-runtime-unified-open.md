# Agent Note: Unified runtime opening and verified capabilities

Status: proposed

English | [中文](2026-12-24-runtime-unified-open.zh.md)

## Problem

`AgentRuntime` only defines `open(ref)` and `shutdown()`. Callers cannot pass current session configuration such as `cwd` or `mcpServers` at open time, and adapters expose inconsistent entry points. In `@cherrystudio/agent-runtime-acp`, `AcpThreadHandle<Desktop>` forks external callers from desktop chat: external `open()` skips `session/resume` and ignores configuration changes on live sessions. Harnesses also differ on how MCP servers behave when restoring sessions on a live or shared process (full replacement vs additive merge vs live reuse), and without declared, verified contracts, callers either drop unsupported options silently or leak stale MCP endpoints across resumes.

## Proposal

Extend `AgentRuntime<CreateOptions, OpenOptions, Handle>` in `@cherrystudio/agent-runtime` with optional `capabilities`, optional `create(options)`, and `open(ref, options?)`.

Define a narrow `RuntimeCapabilities` contract for measured facts only:

- `refusedOptions` — session options rejected upfront before native open or create, including `mcpServerCredentials` for stdio `env` or HTTP `headers`.
- `resumeSemantics` — measured restoration behavior, including `mcpServersMode` (`replace` | `merge` | `reuse`) for live or shared processes.
- `mcpTransports` — verified session MCP transports (`stdio` | `http`).
- `mcpToolsListChanged` — measured response (`full` | `additions` | `none`) to `notifications/tools/list_changed`.

Provide pure helpers in `@cherrystudio/agent-runtime` to validate refused options upfront and evaluate whether a live or shared process can safely be reused when MCP configuration changes during resume (only `replace` permits arbitrary changes; `merge` forbids removals or renames; `reuse` and undeclared harnesses require a fresh process).

Unify `@cherrystudio/agent-runtime-acp`:

- Remove the `AcpThreadHandle<Desktop>` type fork so external and desktop callers share one handle shape and restore path (`session/resume` and `session/load` according to harness preference).
- Accept call-site configuration in `open(thread, options?)`, falling back to `loadConfiguration(thread)` when omitted.
- Enforce `refusedOptions` before native open or create and reject incompatible live-session MCP changes with `fresh-process-required` instead of silently returning stale configuration.
- Declare verified `capabilities` on tested ACP presets (`copilot`, `kimi`, `minimax`, `antigravity`, `vibe`, `poolside`, `goose`, `qwen`, `zcode`) and use the same resume policy in desktop `AcpConnection` so shared processes isolate sessions when resume cannot safely replace MCP servers.

Align `@cherrystudio/agent-runtime-claude-code`, `@cherrystudio/agent-runtime-pi`, `@cherrystudio/agent-runtime-pi-durable`, `@cherrystudio/agent-runtime-codex`, and `@cherrystudio/agent-runtime-cursor` with the unified `AgentRuntime` open/create generics and verified `RuntimeCapabilities` exports while preserving existing direct APIs.

## Alternatives considered

A broad speculative capability matrix would invent unverified boolean flags and hide native differences. Keeping desktop-only ACP hooks separate would continue diverging external and desktop restoration semantics. Routing every MCP change through an external MCP Gateway could mitigate stale endpoints later, but runtimes must still enforce honest restoration semantics when callers attach MCP servers directly.

## Acceptance criteria

- AC1 — `@cherrystudio/agent-runtime` exports `AgentRuntime<CreateOptions, OpenOptions, Handle>`, `RuntimeCapabilities`, upfront refused-option validation, and MCP resume reuse checks with unit coverage for `replace`, `merge`, `reuse`, and undeclared defaults (verification: unit)
- AC2 — `@cherrystudio/agent-runtime-acp` removes the `AcpThreadHandle<Desktop>` type fork, lets external `open(thread, options?)` pass call-site configuration and negotiate `session/resume` or `session/load`, rejects declared refused options before native dispatch, and rejects incompatible live-session MCP changes with `fresh-process-required` (verification: unit)
- AC3 — Verified ACP CLI presets declare `capabilities` and desktop `AcpConnection` avoids reusing a shared process when restoring a session whose MCP configuration cannot be safely replaced by the harness (verification: unit)
- AC4 — Claude Code, Pi, Pi Durable, Codex, and Cursor runtime packages align with the unified `AgentRuntime` contract or export verified `RuntimeCapabilities`, with `ClaudeCodeRuntime.open(thread, options?)` and `createPiRuntime()` covered by unit tests (verification: unit)

## Risks

Unverified harnesses omit `resumeSemantics` and conservatively isolate on MCP changes, which may increase process count until measured. Declaring a wrong `mcpServersMode` would either leak stale MCP servers or over-isolate, so presets only record modes backed by direct harness evidence.
