# Agent Note: Unified runtime opening and verified capabilities

Status: implemented

English | [中文](2026-12-24-runtime-unified-open.zh.md)

## Problem

`AgentRuntime` only defined `open(ref)` and `shutdown()`, forcing adapters to invent divergent entry points and keeping call-site session configuration out of `open()`. In `@cherrystudio/agent-runtime-acp`, `AcpThreadHandle<Desktop>` split external callers from desktop chat, skipping `session/resume` and ignoring live configuration changes on external `open()`. Without measured pre-open declarations for refused options and MCP restoration behavior (`replace`, `merge`, `reuse`), hosts risked silently dropping options or leaking stale MCP endpoints across resumes on shared or live processes.

## Decision

Extend `AgentRuntime<CreateOptions, OpenOptions, Handle>` in `@cherrystudio/agent-runtime` with optional `capabilities`, optional `create(options)`, and `open(ref, options?)`, preserving variance for legacy `open`-only runtimes.

Export `RuntimeCapabilities` (`refusedOptions`, `resumeSemantics`, `mcpTransports`, `mcpToolsListChanged`) from `@cherrystudio/agent-runtime` and its browser-safe `./cli` entry, together with `findRefusedRuntimeOption`, `hasMcpServerCredentials`, `compareMcpServerSets`, and `canReuseProcessOnResume`.

Unify `@cherrystudio/agent-runtime-acp` onto one `AcpThreadHandle` shape without the `<Desktop>` type fork. Accept optional `harness` and `capabilities` on `AcpRuntimeOptions`, accept call-site configuration in `open(thread, configuration?)`, negotiate `session/resume` or `session/load` identically for external and desktop callers, reject declared `refusedOptions` before connecting, and reject incompatible live-session MCP changes with `fresh-process-required`.

Declare verified `capabilities` on measured ACP CLI presets (`copilot`, `kimi`, `minimax`, `antigravity`, `vibe`, `poolside` as `replace`; `goose` as `merge`; `qwen`, `zcode` as `reuse`) and guard desktop `AcpConnection` process sharing so resumed sessions on non-`replace` harnesses restore in a fresh process.

Align `@cherrystudio/agent-runtime-claude-code` (`open(thread, options?)` + `claudeCodeCapabilities`), `@cherrystudio/agent-runtime-pi` (`createPiRuntime()` + `piRuntimeCapabilities`), `@cherrystudio/agent-runtime-pi-durable` (`piDurableRuntimeCapabilities`), `@cherrystudio/agent-runtime-codex` (`codexRuntimeCapabilities`), and `@cherrystudio/agent-runtime-cursor` (`cursorRuntimeCapabilities`) with the unified contract.

## Alternatives considered

A broad speculative capability matrix would invent unverified boolean flags and hide native differences. Keeping desktop-only ACP hooks separate would continue diverging external and desktop restoration semantics. Routing MCP through an external MCP Gateway can reduce churn later, but runtimes must still enforce honest restoration semantics when callers attach MCP servers directly.

## Consequences

Unverified harnesses omit `resumeSemantics` and isolate conservatively when MCP servers change on resume. Presets only declare modes backed by direct harness evidence, so adding new sharing-safe presets requires measuring their restore behavior first. Low-level protocol helpers (`startPiRpc`, `connectAcpStdio`) remain available alongside the unified runtime entry points.

## Verification

- AC1 — `pnpm --filter @cherrystudio/agent-runtime test`: `packages/agent-runtime/tests/capabilities.test.ts` verifies `AgentRuntime` generic variance, upfront `findRefusedRuntimeOption` checks including `mcpServerCredentials`, and `canReuseProcessOnResume` across `replace`, `merge`, `reuse`, and undeclared capabilities (58/58 tests passed).
- AC2 — `pnpm test:agent-runtime-acp packages/agent-runtime-acp/tests/runtime.test.ts packages/agent-runtime-acp/tests/lifecycle.test.ts packages/agent-runtime-acp/tests/desktopWire.test.ts`: verifies unified `AcpThreadHandle`, call-site `open(thread, options)` with `session/resume` and `preferredRestore: 'load'`, pre-connect `refusedOptions` rejection, and `fresh-process-required` on incompatible live MCP updates (84/84 tests passed).
- AC3 — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts -t "applies verified MCP resume semantics|shares compatible|isolates .* browser credentials"`: verifies desktop `AcpConnection` reuses shared processes on resume for `copilot` (`replace`) and isolates into fresh processes for `goose` (`merge`) and `qwen` (`reuse`) (15/15 tests passed).
- AC4 — `pnpm --filter @cherrystudio/agent-runtime-pi exec vitest run tests/rpc.test.ts` (16/16 passed), `pnpm test:agent-runtime-claude-code packages/agent-runtime-claude-code/tests/runtime.test.ts -t "opens a saved Claude thread with call-site options"` (passed), and package plus `pnpm typecheck:node` / `pnpm typecheck:web` checks verify alignment across Claude Code, Pi, Pi Durable, Codex, and Cursor.
