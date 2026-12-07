# Agent Note: Local runtime completeness for Antigravity/Qwen subagents, Codex tools/subagents/account, and Qwen re-login

Status: implemented

English | [中文](2026-12-07-local-runtime-codex-antigravity-qwen-completeness.zh.md)

## Problem

Follow-up manual testing over the encapsulated ACP runtime ([Local runtime ACP boundary encapsulation](2026-12-07-local-runtime-acp-encapsulation.md)) revealed four runtime completeness gaps:

1. **Antigravity `invoke_subagent` without child activity**: Antigravity CLI (`agy 1.5.24`) emits `invoke_subagent` only as an ordinary tool call on stdout ACP without `subagent_update` notifications or `session` links, leaving Right Pane `子智能体` empty.
2. **Codex tool fallback, missing/unclickable subagents, and masked ChatGPT login**:
   - Shell-inherited `OPENAI_API_KEY` or `OPENAI_BASE_URL` caused [readCodexAccount](../../../../packages/agent-runtime-codex/src/launcher.ts) to short-circuit to `status: 'unknown'`, displaying `登录` even when Codex was signed in with ChatGPT.
   - [CodexSession](../../../../packages/agent-runtime-codex/src/session.ts) emitted raw item types (`commandExecution`, `fileChange`, `mcpToolCall`, `webSearch`) directly into tool parts, falling back to `MCP: commandExecution` cards in [chooseTool](../../../../src/renderer/components/chat/messages/tools/chooseTool.tsx).
   - `collabAgentToolCall`, `subAgentActivity`, and child thread turns (`thread/read`) were ignored, omitting Codex subagent cards and Right Pane subagent conversations. Newer Codex servers (`v0.174.0`) also emit `subAgentActivity` without `collabAgentToolCall`, leaving `parentToolCallId` unset (making Right Pane rows unclickable), while mapping `model` into `description` overrode the row title via `activeText`.
3. **Qwen Code missing account state and terminal auth choices**: [qwenCli](../../../../packages/agent-runtime-qwen-acp/src/cli.ts) lacked an account reader and `cliLogin` options for `--auth-type=qwen-oauth`, `--auth-type=qwen-subscription`, and `--auth-type=openai`, and did not expose `credentialEnvironment`, so Qwen could neither show signed-in state nor switch/re-authenticate cleanly.
4. **Qwen Code delegated `agent` subagents without ACP `subagent_update`**: Qwen CLI (`0.29.x`) writes per-subagent metadata and transcripts under `~/.qwen/projects/<sanitizeCwd(cwd)>/subagents/<sessionId>/agent-*.{meta.json,jsonl}`, while ACP stdout only emits generic `ToolCall` updates without `subagent_update` or `session` links.

## Decision

Complete all four items behind the existing protocol-neutral Shared and Driver contracts, keeping all protocol details inside their respective Main/package adapters:

### 1. Antigravity `invoke_subagent` Transcript Bridge

- Registered `'external.antigravity.brain'` in [pathRegistry](../../../../src/main/core/paths/pathRegistry.ts) (`~/.gemini/antigravity-cli/brain`).
- Added `emitUpdate?: (notification: SessionNotification) => void` and `cwd?: string` to [AcpHarnessAdapter](../../../../packages/agent-runtime-acp/src/harness.ts) (`bindSession` in [client](../../../../packages/agent-runtime-acp/src/client.ts)) so harness adapters can inspect session `cwd` and feed standard ACP v1.35 `SessionNotification`s into `AcpRuntime` routing.
- Added [AntigravitySubagentBridge](../../../../packages/agent-runtime-antigravity-acp/src/subagent.ts) and incremental [antigravitySubagent](../../../../src/main/ai/runtime/acp/antigravitySubagent.ts) transcript watching wired in [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts). When parent `invoke_subagent` tool calls appear, it watches UUID-validated `transcript.jsonl` files for parent (`Created the following subagent`) and child sessions (`PLANNER_RESPONSE` thinking/tool calls/`send_message`/usage/`DONE`, `GENERIC` FIFO tool outputs, `SYSTEM_MESSAGE` completion), emits standard `subagent_update`, `tool_call_update` (`session` link), `session_message`, and child stream updates, and automatically disables itself if upstream emits native `subagent_update`.

### 2. Codex Account Detection, Tool Normalization, and Subagent Projection

- Added `hasExplicitOpenAiEnvOverride` on `CodexLaunch` ([launcher](../../../../packages/agent-runtime-codex/src/launcher.ts), [codexLaunch](../../../../src/main/ai/runtime/codex/codexLaunch.ts)) so `readCodexAccount` and `readCodexSubscriptionUsage` only skip `account/read` when `OPENAI_API_KEY` or `OPENAI_BASE_URL` is explicitly configured in Cherry rather than inherited from shell env.
- Added [codexToolPresentation](../../../../src/main/ai/runtime/codex/codexToolPresentation.ts) (`buildCodexExternalTool`) to normalize `commandExecution` (`read`, `listFiles`, `search`, shell with live `outputDelta`), `fileChange` (preserving `diffPaths` for [ReportArtifacts](../../../../src/renderer/components/chat/messages/tools/agent/ReportArtifacts.tsx)), `mcpToolCall`, `dynamicToolCall`, `webSearch`, `imageView`, and `collabAgentToolCall` (`session` links) into protocol-neutral `ExternalToolPresentation` while passing through `mcp__*` Cherry automation tools unchanged.
- Extended [CodexSession](../../../../packages/agent-runtime-codex/src/session.ts) (`protocol.ts`, `responses.ts`) and [CodexSessionHost](../../../../src/main/ai/runtime/codex/CodexSessionHost.ts) to emit `tool-output-delta`, track `collabAgentToolCall` + `subAgentActivity` + child `thread/read` hydration + live child notifications, preserve stable `parentToolCallId` linkage (linking `subAgentActivity` `started` item IDs or synthetic `subagent:<threadId>` fallbacks), keep `model` in `subagentType` instead of `description` so the path/prompt title stays visible and clickable in the Right Pane, and project detached `LocalSource` subagent flows (`background-tasks`, `background-task-event`, `data-agent-session-message`, child reasoning/tools/text).

### 3. Qwen Account Status, Terminal Re-Login, and Subagent Transcript Bridge

- Extended `CliAuthOption` ([agent-runtime cli](../../../../packages/agent-runtime/src/cli.ts)) and `LocalAgentTerminalLoginSchema` ([localAgent](../../../../src/shared/ai/localAgent.ts)) with `terminal` / `cli-option` support across [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts), [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx), and [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx).
- Added [readQwenAccount](../../../../packages/agent-runtime-qwen-acp/src/adapter.ts) reading Qwen's `settings.json`, `oauth_creds.json`, token-validated `subscription_credentials.json`, and `launch.env` (wired in [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts)), alongside `qwen-oauth`, `qwen-subscription`, `qwen-openai`, and `credentialEnvironment` in [qwenCli](../../../../packages/agent-runtime-qwen-acp/src/cli.ts).
- Registered `'external.qwen.projects'` in [pathRegistry](../../../../src/main/core/paths/pathRegistry.ts) (`~/.qwen/projects`), added [QwenSubagentBridge](../../../../packages/agent-runtime-qwen-acp/src/subagent.ts) (`createQwenAcpAdapter`), and wired [qwenSubagent](../../../../src/main/ai/runtime/acp/qwenSubagent.ts) in [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts) to watch `agent-*.{meta.json,jsonl}` incrementally, emit standard ACP `subagent_update` + linked `tool_call_update` (`session` link and descriptive title replacing bare `ToolCall`) + `session_message` + child thinking/tools/messages/usage, and back off immediately if Qwen emits native `subagent_update`.

## Alternatives considered

1. **Synthesizing shallow summary-only subagent cards from `invoke_subagent` arguments**: Rejected because users lose child reasoning, tool invocations, token usage, and child messages in the Right Pane. Reading per-session JSONL transcripts feeds Cherry's existing ACP v1.35 subagent projection natively.
2. **Adding special-case tool renderers in Renderer for Codex raw item names (`commandExecution`, `fileChange`, etc.)**: Rejected because it leaks Codex protocol internals into Renderer components; normalizing at `CodexSessionHost` into `ExternalToolPresentation` reuses the shared `ExternalTool` UI.
3. **Spawning `qwen` CLI subprocesses for every account status probe**: Rejected as slow and fragile; reading Qwen's documented credential/settings files checks auth state in milliseconds without spawning Node CLI processes.

## Consequences

- Antigravity `invoke_subagent`, Codex tool items & subagents, and Qwen account/re-login work through the shared `ExternalToolPresentation`, `data-agent-session-message`, and `CliAuthOption` contracts with zero UI special-casing.
- Antigravity transcript bridging depends on Antigravity CLI's `.system_generated/logs/transcript.jsonl` schema and automatically yields if native ACP `subagent_update` notifications are emitted.
- Codex child subagent hydration assumes `codex app-server` responds to `thread/read` (`includeTurns: true`); polling intervals are cleared cleanly when a turn ends or the session closes.

## Verification

- AC1 — Antigravity `invoke_subagent` transcript bridge: [antigravityProtocol.test.ts](../../../../src/main/ai/runtime/acp/__tests__/antigravityProtocol.test.ts) verifies parallel `invoke_subagent` correlation, child transcript streaming (`thinking`, `read_file`, `run_command`, `send_message`, `usage_update`, `DONE` / `SYSTEM_MESSAGE`), UUID guard, and native `subagent_update` suppression.
- AC2 — Codex ChatGPT account detection with shell env: [launcher.test.ts](../../../../packages/agent-runtime-codex/tests/launcher.test.ts) verifies `hasExplicitOpenAiEnvOverride: false` queries `account/read` despite shell `OPENAI_API_KEY`.
- AC3 — Codex tool normalization and subagents: [codexToolPresentation.test.ts](../../../../src/main/ai/runtime/codex/__tests__/codexToolPresentation.test.ts), [codexSubagent.test.ts](../../../../src/main/ai/runtime/codex/__tests__/codexSubagent.test.ts), [session.test.ts](../../../../packages/agent-runtime-codex/tests/session.test.ts), [connections.test.ts](../../../../src/main/ai/runtime/__tests__/connections.test.ts), [agentRightPaneProjection.test.ts](../../../../src/renderer/pages/agents/components/AgentRightPane/__tests__/agentRightPaneProjection.test.ts), and [ReportArtifacts.test.tsx](../../../../src/renderer/components/chat/messages/tools/agent/__tests__/ReportArtifacts.test.tsx) verify all Codex tool item normalizations, `diffPaths`, `collabAgentToolCall` + `subAgentActivity` (`started` `parentToolCallId` linkage & clickable Right Pane projection with `subagentType`) + `thread/read` subagent projection.
- AC4 — Qwen account state, terminal re-login, and subagent transcript bridge: [qwenAccount.test.ts](../../../../src/main/ai/runtime/acp/__tests__/qwenAccount.test.ts), [qwenSubagent.test.ts](../../../../src/main/ai/runtime/acp/__tests__/qwenSubagent.test.ts), [launch.test.ts](../../../../src/main/services/codeCli/__tests__/launch.test.ts), and [LocalAgentLogin.test.tsx](../../../../src/renderer/pages/code/components/__tests__/LocalAgentLogin.test.tsx) verify OAuth/Subscription/OpenAI account probing, `--auth-type` terminal launches, signed-in re-authentication dialog, and Qwen `agent-*.{meta.json,jsonl}` subagent transcript projection + `ToolCall` title upgrade.

