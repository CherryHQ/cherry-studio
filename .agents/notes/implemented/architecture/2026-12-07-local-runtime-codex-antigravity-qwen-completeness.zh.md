# Agent Note: 本地运行时完整性补全（Antigravity/Qwen 子智能体、Codex 工具与子智能体、Qwen 重登与账号状态）

Status: implemented

[English](2026-12-07-local-runtime-codex-antigravity-qwen-completeness.md) | 中文

## Problem

在完成 ACP 边界封装（[本地运行时 ACP 边界封装](2026-12-07-local-runtime-acp-encapsulation.md)）后的实机测试中，发现四项运行时能力缺口：

1. **Antigravity `invoke_subagent` 缺少子智能体过程流**：Antigravity CLI（`agy 1.5.24`）仅在标准输出 ACP 流中将 `invoke_subagent` 作为普通工具输出，未发送 `subagent_update` 或 `session` 关联内容，导致右侧面板`子智能体`为空。
2. **Codex 工具卡片退化、子智能体缺失/不可点击且 ChatGPT 登录状态被遮蔽**：
   - Shell 继承的 `OPENAI_API_KEY` 或 `OPENAI_BASE_URL` 会触发 [readCodexAccount](../../../../packages/agent-runtime-codex/src/launcher.ts) 早退返回 `status: 'unknown'`，使用户即便已登录 ChatGPT 也显示为`登录`。
   - [CodexSession](../../../../packages/agent-runtime-codex/src/session.ts) 将原始项类型（`commandExecution`、`fileChange`、`mcpToolCall`、`webSearch`）直接透传给工具事件，导致 [chooseTool](../../../../src/renderer/components/chat/messages/tools/chooseTool.tsx) 全部退化渲染为 `MCP: commandExecution`。
   - 协议层忽略了 `collabAgentToolCall`、`subAgentActivity` 与子线程历史读取（`thread/read`），导致 Codex 子智能体卡片与右侧面板对话缺失。此外新版 Codex（`v0.174.0`）仅发 `subAgentActivity` 而无 `collabAgentToolCall`，导致 `parentToolCallId` 为空（右侧面板列表不可点击打开详情），且把 `model` 写入 `description` 经由 `activeText` 覆盖了子智能体行标题。
3. **Qwen Code 缺少账号状态读取与重登切换选项**：[qwenCli](../../../../packages/agent-runtime-qwen-acp/src/cli.ts) 未声明账号读取、`credentialEnvironment` 以及 `--auth-type=qwen-oauth` / `qwen-subscription` / `openai` 终端认证入口，既无法展示真实已登录状态，也无法在弹窗中完成重新登录或切换认证模式。
4. **Qwen Code 委派 `agent` 子智能体缺少 ACP `subagent_update`**：Qwen CLI（`0.29.x`）将子智能体元数据与完整对话持久化在 `~/.qwen/projects/<sanitizeCwd(cwd)>/subagents/<sessionId>/agent-*.{meta.json,jsonl}`，而 stdout ACP 流仅发送标题为 `ToolCall` 的工具更新，未发送 `subagent_update` 或 `session` 链接。

## Decision

在既有的协议无关 Shared 与 Driver 契约下，将四项补全完整封装在各自 Main 与包适配器内部：

### 1. Antigravity `invoke_subagent` 转录桥接

- 在 [pathRegistry](../../../../src/main/core/paths/pathRegistry.ts) 注册 `'external.antigravity.brain'`（`~/.gemini/antigravity-cli/brain`）。
- 在 [AcpHarnessAdapter](../../../../packages/agent-runtime-acp/src/harness.ts) 与 [client](../../../../packages/agent-runtime-acp/src/client.ts) 的 `bindSession` 中暴露 `emitUpdate?: (notification: SessionNotification) => void` 与 `cwd?: string`，允许适配器读取会话工作目录并将标准 ACP v1.35 `SessionNotification` 注入 `AcpRuntime` 路由。
- 新增纯状态机 [AntigravitySubagentBridge](../../../../packages/agent-runtime-antigravity-acp/src/subagent.ts) 与增量文件监听 [antigravitySubagent](../../../../src/main/ai/runtime/acp/antigravitySubagent.ts)，并在 [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts) 接入：当父会话触发 `invoke_subagent` 时，校验 UUID 并监听父子 `transcript.jsonl`（解析父 `Created the following subagent`、子 `PLANNER_RESPONSE` 思考/工具/`send_message`/用量/`DONE`、`GENERIC` FIFO 工具结果与 `SYSTEM_MESSAGE` 完成消息），注入标准 `subagent_update`、`tool_call_update`（`session` 链接）、`session_message` 与子会话流；若上游后续发出原生 `subagent_update` 则自动停用桥接。

### 2. Codex 账号探测修复、全量工具归一化与子智能体投影

- 为 `CodexLaunch` 增加 `hasExplicitOpenAiEnvOverride`（[launcher](../../../../packages/agent-runtime-codex/src/launcher.ts)、[codexLaunch](../../../../src/main/ai/runtime/codex/codexLaunch.ts)），仅当 Cherry 自身配置了 `OPENAI_API_KEY` 或 `OPENAI_BASE_URL` 时跳过 `account/read`，不再被宿主 shell 环境变量误判。
- 新增 [codexToolPresentation](../../../../src/main/ai/runtime/codex/codexToolPresentation.ts)（`buildCodexExternalTool`），将 `commandExecution`（区分 `read`/`listFiles`/`search`/shell 及实时 `outputDelta`）、`fileChange`（保留供 [ReportArtifacts](../../../../src/renderer/components/chat/messages/tools/agent/ReportArtifacts.tsx) 使用的 `diffPaths`）、`mcpToolCall`、`dynamicToolCall`、`webSearch`、`imageView` 与 `collabAgentToolCall`（含 `session` 跳转链接）归一化为协议无关的 `ExternalToolPresentation`，同时原样保留 `mcp__*` Cherry 自动化工具。
- 扩展 [CodexSession](../../../../packages/agent-runtime-codex/src/session.ts)（`protocol.ts`、`responses.ts`）与 [CodexSessionHost](../../../../src/main/ai/runtime/codex/CodexSessionHost.ts)，支持 `tool-output-delta`、监听 `collabAgentToolCall` + `subAgentActivity`、通过 `thread/read` 与实时子线程通知水合子智能体、从 `subAgentActivity` `started` 项提取 `parentToolCallId`（缺省时回退 `subagent:<threadId>`）并将模型名写入 `subagentType` 而非 `description`，确保子智能体行保留路径/提示词标题且可点击打开独立 `LocalSource` 详情流。

### 3. Qwen 账号状态、终端重登与子智能体转录桥接

- 为 `CliAuthOption`（[agent-runtime cli](../../../../packages/agent-runtime/src/cli.ts)）与 `LocalAgentTerminalLoginSchema`（[localAgent](../../../../src/shared/ai/localAgent.ts)）增加 `terminal` / `cli-option` 认证分支，贯通 [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts)、[LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) 与 [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx)。
- 实现并导出 [readQwenAccount](../../../../packages/agent-runtime-qwen-acp/src/adapter.ts)（按 `settings.json`、`oauth_creds.json`、含有效令牌校验的 `subscription_credentials.json` 及 `launch.env` 探测登录态，并在 [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts) 接入），同时在 [qwenCli](../../../../packages/agent-runtime-qwen-acp/src/cli.ts) 配置 `qwen-oauth`、`qwen-subscription`、`qwen-openai` 三种终端重登选项与 `credentialEnvironment`。
- 在 [pathRegistry](../../../../src/main/core/paths/pathRegistry.ts) 注册 `'external.qwen.projects'`（`~/.qwen/projects`），新增 [QwenSubagentBridge](../../../../packages/agent-runtime-qwen-acp/src/subagent.ts)（`createQwenAcpAdapter`）与增量监听 [qwenSubagent](../../../../src/main/ai/runtime/acp/qwenSubagent.ts) 并接入 [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts)，监听 `agent-*.{meta.json,jsonl}`，注入标准 `subagent_update`、`tool_call_update`（附加 `session` 链接并替换裸 `ToolCall` 标题）、`session_message` 与子思考/工具/回复/用量，并在上游出现原生 `subagent_update` 时自动让位。

## Alternatives considered

1. **仅根据 `invoke_subagent` 入参伪造摘要卡片**：被拒绝，用户会在右侧面板丢失子智能体的思考过程、工具调用、Token 用量与对话流；通过监听每会话 JSONL 转录文件可直接复用既有 ACP v1.35 子智能体投影管线。
2. **在 Renderer 为 Codex 原始工具名（`commandExecution`、`fileChange` 等）增加特判卡片**：被拒绝，会把 Codex 协议细节泄漏到 Renderer；在 `CodexSessionHost` 入口归一化为 `ExternalToolPresentation` 可直接复用共享 `ExternalTool` UI。
3. **每次账号探测启动 `qwen` CLI 子进程**：被拒绝，启动成本高且不稳定；直接读取 Qwen 的配置文件与凭证文件可在毫秒级准确判断登录状态。

## Consequences

- Antigravity `invoke_subagent`、Codex 工具卡片与子智能体以及 Qwen 账号状态和重登选项全部通过共享的 `ExternalToolPresentation`、`data-agent-session-message` 与 `CliAuthOption` 契约工作，无前端特判。
- Antigravity 桥接依赖 CLI 的 `.system_generated/logs/transcript.jsonl` 格式，并在上游发送原生 `subagent_update` 时自动让位停用。
- Codex 子智能体水合依赖 `codex app-server` 支持 `thread/read`（`includeTurns: true`）；轮询定时器会在轮次结束或连接关闭时清理。

## Verification

- AC1 — Antigravity `invoke_subagent` 子智能体流：[antigravityProtocol.test.ts](../../../../src/main/ai/runtime/acp/__tests__/antigravityProtocol.test.ts) 验证了并行 `invoke_subagent` 关联、子转录流（`thinking`、`read_file`、`run_command`、`send_message`、`usage_update`、`DONE` / `SYSTEM_MESSAGE`）、UUID 校验及原生 `subagent_update` 让位停用。
- AC2 — Codex ChatGPT 登录态不被环境变量遮蔽：[launcher.test.ts](../../../../packages/agent-runtime-codex/tests/launcher.test.ts) 验证 `hasExplicitOpenAiEnvOverride: false` 在存在 shell `OPENAI_API_KEY` 时仍查询 `account/read`。
- AC3 — Codex 工具归一化与子智能体：[codexToolPresentation.test.ts](../../../../src/main/ai/runtime/codex/__tests__/codexToolPresentation.test.ts)、[codexSubagent.test.ts](../../../../src/main/ai/runtime/codex/__tests__/codexSubagent.test.ts)、[session.test.ts](../../../../packages/agent-runtime-codex/tests/session.test.ts)、[connections.test.ts](../../../../src/main/ai/runtime/__tests__/connections.test.ts)、[agentRightPaneProjection.test.ts](../../../../src/renderer/pages/agents/components/AgentRightPane/__tests__/agentRightPaneProjection.test.ts) 与 [ReportArtifacts.test.tsx](../../../../src/renderer/components/chat/messages/tools/agent/__tests__/ReportArtifacts.test.tsx) 验证全量 Codex 工具归一化、`diffPaths`、`collabAgentToolCall` + `subAgentActivity`（`started` `parentToolCallId` 关联及带 `subagentType` 的可点击右侧面板投影）与 `thread/read` 子智能体投影。
- AC4 — Qwen 账号状态、终端重登与子智能体桥接：[qwenAccount.test.ts](../../../../src/main/ai/runtime/acp/__tests__/qwenAccount.test.ts)、[qwenSubagent.test.ts](../../../../src/main/ai/runtime/acp/__tests__/qwenSubagent.test.ts)、[launch.test.ts](../../../../src/main/services/codeCli/__tests__/launch.test.ts) 与 [LocalAgentLogin.test.tsx](../../../../src/renderer/pages/code/components/__tests__/LocalAgentLogin.test.tsx) 验证 OAuth / 订阅 / OpenAI 账号探测、`--auth-type` 终端启动、已登录态重新登录弹窗以及 `agent-*.{meta.json,jsonl}` 子智能体投影与 `ToolCall` 标题升级。

