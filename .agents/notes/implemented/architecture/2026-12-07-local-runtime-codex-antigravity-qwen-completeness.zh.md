# Agent Note: 本地运行时完整性补全（Antigravity/Qwen/Grok 子智能体、Codex 工具与子智能体、Qwen/Grok 认证与重登）

Status: implemented

[English](2026-12-07-local-runtime-codex-antigravity-qwen-completeness.md) | 中文

## Problem

在完成 ACP 边界封装（[本地运行时 ACP 边界封装](2026-12-07-local-runtime-acp-encapsulation.md)）后的实机测试中，发现五项运行时能力缺口：

1. **Antigravity `invoke_subagent` 缺少子智能体过程流**：Antigravity CLI（`agy 1.5.24`）仅在标准输出 ACP 流中将 `invoke_subagent` 作为普通工具输出，未发送 `subagent_update` 或 `session` 关联内容，导致右侧面板`子智能体`为空。
2. **Codex 工具卡片退化、子智能体缺失/不可点击且 ChatGPT 登录状态被遮蔽**：
   - Shell 继承的 `OPENAI_API_KEY` 或 `OPENAI_BASE_URL` 会触发 [readCodexAccount](../../../../packages/agent-runtime-codex/src/launcher.ts) 早退返回 `status: 'unknown'`，使用户即便已登录 ChatGPT 也显示为`登录`。
   - [CodexSession](../../../../packages/agent-runtime-codex/src/session.ts) 将原始项类型（`commandExecution`、`fileChange`、`mcpToolCall`、`webSearch`）直接透传给工具事件，导致 [chooseTool](../../../../src/renderer/components/chat/messages/tools/chooseTool.tsx) 全部退化渲染为 `MCP: commandExecution`。
   - 协议层忽略了 `collabAgentToolCall`、`subAgentActivity` 与子线程历史读取（`thread/read`），导致 Codex 子智能体卡片与右侧面板对话缺失。此外新版 Codex（`v0.174.0`）仅发 `subAgentActivity` 而无 `collabAgentToolCall`，导致 `parentToolCallId` 为空（右侧面板列表不可点击打开详情），且把 `model` 写入 `description` 经由 `activeText` 覆盖了子智能体行标题。
3. **Qwen Code 缺少账号状态读取与重登切换选项**：[qwenCli](../../../../packages/agent-runtime-qwen-acp/src/cli.ts) 未声明账号读取、`credentialEnvironment` 以及 `--auth-type=qwen-oauth` / `qwen-subscription` / `openai` 终端认证入口，既无法展示真实已登录状态（含 `0.29.5` `subscription_credentials.json` 中的嵌套 `tokens` 结构），也无法在弹窗中完成重新登录或切换认证模式。
4. **Qwen Code 委派 `agent` 子智能体缺少 ACP `subagent_update`**：Qwen CLI（`0.29.x`）将子智能体元数据与完整对话持久化在 `$QWEN_RUNTIME_DIR/projects`（回退至 `$QWEN_HOME/projects` 或 `~/.qwen/projects`）下的 `subagents/<sessionId>/agent-*.{meta.json,jsonl}`，而 stdout ACP 流仅发送标题为 `ToolCall` 的工具更新，未发送 `subagent_update` 或 `session` 链接。
5. **Grok Build 2.x ACP 协议变更与原生子智能体通知**：升级至 Grok Build 2.x 后，额度接口由 `_x.ai/billing` 变为 `_x.ai/account/usage`、`grok-browser` 新增自动打开授权链接、权限参数变更、账号态改为以 `initialize` 返回的 `_meta.defaultAuthMethodId` 与 `authMethods` 为准，且子智能体通过 `_x.ai/session_notification`（`subagent_spawned`、`subagent_progress`、`subagent_finished`）、子 `session/update` 流与 `_x.ai/subagent/cancel` 暴露而非标准 `subagent_update`。

## Decision

在既有的协议无关 Shared 与 Driver 契约下，将五项补全完整封装在各自 Main 与包适配器内部：

### 1. Antigravity `invoke_subagent` 转录桥接

- 在 [pathRegistry](../../../../src/main/core/paths/pathRegistry.ts) 注册 `'external.antigravity.brain'`（`~/.gemini/antigravity-cli/brain`）。
- 在 [AcpHarnessAdapter](../../../../packages/agent-runtime-acp/src/harness.ts) 与 [client](../../../../packages/agent-runtime-acp/src/client.ts) 的 `bindSession` 中暴露 `emitUpdate?: (notification: SessionNotification) => void` 与 `cwd?: string`，允许适配器读取会话工作目录并将标准 ACP v1.35 `SessionNotification` 注入 `AcpRuntime` 路由。
- 新增纯状态机 [AntigravitySubagentBridge](../../../../packages/agent-runtime-antigravity-acp/src/subagent.ts) 与增量文件监听 [antigravitySubagent](../../../../src/main/ai/runtime/acp/antigravitySubagent.ts)，并在 [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts) 接入：当父会话触发 `invoke_subagent` 时，校验 UUID 并监听父子 `transcript.jsonl`（解析父 `Created the following subagent`、子 `PLANNER_RESPONSE` 思考/工具/`send_message`/用量/`DONE`、`GENERIC` FIFO 工具结果与 `SYSTEM_MESSAGE` 完成消息），注入标准 `subagent_update`、`tool_call_update`（`session` 链接）、`session_message` 与子会话流；若上游后续发出原生 `subagent_update` 则自动停用桥接。

### 2. Codex 账号探测修复、全量工具归一化与子智能体投影

- 为 `CodexLaunch` 增加 `hasExplicitOpenAiEnvOverride`（[launcher](../../../../packages/agent-runtime-codex/src/launcher.ts)、[codexLaunch](../../../../src/main/ai/runtime/codex/codexLaunch.ts)），仅当 Cherry 自身配置了 `OPENAI_API_KEY` 或 `OPENAI_BASE_URL` 时跳过 `account/read`，不再被宿主 shell 环境变量误判。
- 新增 [codexToolPresentation](../../../../src/main/ai/runtime/codex/codexToolPresentation.ts)（`buildCodexExternalTool`），将 `commandExecution`（区分 `read`/`listFiles`/`search`/shell 及实时 `outputDelta`）、`fileChange`（将 unified diff——保留 hunk 内以 `-- ` / `++ ` 开头的实际代码行——与删除文件拆解为结构化 `oldText`/`newText` 并保留供 [ReportArtifacts](../../../../src/renderer/components/chat/messages/tools/agent/ReportArtifacts.tsx) 使用的 `diffPaths`）、`mcpToolCall`、`dynamicToolCall`、`webSearch`、`imageView`、`collabAgentToolCall` 与 `subAgentActivity`（含 `session` 跳转链接）归一化为协议无关的 `ExternalToolPresentation`，同时原样保留 `mcp__*` Cherry 自动化工具。
- 扩展 [CodexSession](../../../../packages/agent-runtime-codex/src/session.ts)（`protocol.ts`、`responses.ts`）与 [CodexSessionHost](../../../../src/main/ai/runtime/codex/CodexSessionHost.ts)，支持 `tool-output-delta`、监听 `collabAgentToolCall` + `subAgentActivity`（无 `collabAgentToolCall` 时先发送一等工具事件 `subAgentActivity` 再发射 `subagent-update`）、通过 `thread/read` 与实时子线程通知水合子智能体，并将模型名写入 `subagentType` 而非 `description`，确保子智能体行保留路径/提示词标题且可点击打开独立 `LocalSource` 详情流。

### 3. Qwen 账号状态、终端重登与子智能体转录桥接

- 为 `CliAuthOption`（[agent-runtime cli](../../../../packages/agent-runtime/src/cli.ts)）与 `LocalAgentTerminalLoginSchema`（[localAgent](../../../../src/shared/ai/localAgent.ts)）增加 `terminal` / `cli-option` 认证分支，贯通 [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts)、[LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) 与 [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx)。
- 实现并导出 [readQwenAccount](../../../../packages/agent-runtime-qwen-acp/src/adapter.ts)（按 `settings.json`、`oauth_creds.json`、兼容顶层字段与 Qwen `0.29.5` 嵌套 `tokens` 结构的 `subscription_credentials.json` 及 `launch.env` 探测登录态，并在 [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts) 接入），同时在 [qwenCli](../../../../packages/agent-runtime-qwen-acp/src/cli.ts) 配置 `qwen-oauth`、`qwen-subscription`、`qwen-openai` 三种终端重登选项与 `credentialEnvironment`。
- 在 [pathRegistry](../../../../src/main/core/paths/pathRegistry.ts) 注册 `'external.qwen.projects'`（`~/.qwen/projects`），新增 [QwenSubagentBridge](../../../../packages/agent-runtime-qwen-acp/src/subagent.ts)（`createQwenAcpAdapter`）与增量监听 [qwenSubagent](../../../../src/main/ai/runtime/acp/qwenSubagent.ts)（`resolveQwenProjectsDir` 按绝对路径 `QWEN_RUNTIME_DIR` > `QWEN_HOME` > `~/.qwen/projects` 解析）并接入 [acpPresets](../../../../src/main/ai/runtime/acp/acpPresets.ts)，监听 `agent-*.{meta.json,jsonl}`，注入标准 `subagent_update`、`tool_call_update`（附加 `session` 链接并替换裸 `ToolCall` 标题）、`session_message` 与子思考/工具/回复/用量，并在上游出现原生 `subagent_update` 时自动让位。

### 4. Grok Build 2.x 兼容与原生子智能体桥接

- 更新 [grokCli](../../../../packages/agent-runtime-grok-acp/src/cli.ts)：补齐 2.x 环境变量、`externalCredentialMethods`（`cached_token`、`xai.api_key`、`grok.com`）、`grok-browser` `autoOpenUrl: true` 与 2.x 权限及旁路参数（`agent --always-approve stdio`、`default`/`plan`/`read-only`）。
- 重构 [accountUsage](../../../../packages/agent-runtime-grok-acp/src/accountUsage.ts) 与 [adapter](../../../../packages/agent-runtime-grok-acp/src/adapter.ts)（`readGrokAccount`、`readGrokSubscriptionUsage`、`readGrokModelCatalog`）：优先读取 ACP `initialize` 返回的 `_meta.defaultAuthMethodId`、`authMethods` 与 `_x.ai/account/usage` 再回退环境变量探测，在 `_x.ai/account/usage` 返回 `-32601` 时兼容回退 1.x `_x.ai/billing`，并在 `_x.ai/models/list` 前先执行非交互 `cached_token`/`xai.api_key` 鉴权。
- 扩展 [harness](../../../../packages/agent-runtime-acp/src/harness.ts)、[client](../../../../packages/agent-runtime-acp/src/client.ts)、[desktopUpdates](../../../../packages/agent-runtime-acp/src/desktopUpdates.ts) 与 [runtime](../../../../packages/agent-runtime-acp/src/runtime.ts) 的 `observeChildUpdate(update, sessionId)`（仅显式订阅时接收子会话事件，`observeUpdate(update)` 保持仅观察根会话）与 `cancelSubagent(childSessionId)` 挂钩；新增 [GrokSubagentBridge](../../../../packages/agent-runtime-grok-acp/src/subagent.ts) 转译 `_x.ai/session_notification`（`subagent_spawned`、`subagent_progress`、`subagent_finished`），通过 `_meta.taskCallId` 将子会话 `session/update` 关联到父级任务工具并透传 `_x.ai/subagent/cancel`。

### 5. ACP 运行中引导扩展（OMP、CodeBuddy、Kiro、Qwen、Antigravity）

- **OMP（`_session/steering`）**：更新 [ompAcpAdapter](../../../../packages/agent-runtime-omp-acp/src/adapter.ts)，当 `initializeMetadata?.steering.supported === true` 时通过 `_session/steering` 发送 `{ sessionId, prompt }`。
- **CodeBuddy（`session/steer`）**：更新 [codeBuddyPreset](../../../../packages/agent-runtime-codebuddy-acp/src/adapter.ts)，通过 `session/steer` 发送 `{ sessionId, contentBlocks, clientUserMessageId }`。
- **Kiro（`_session/steer`）**：更新 [kiroAcpAdapter](../../../../packages/agent-runtime-kiro-acp/src/adapter.ts)，仅在纯文本引导时通过 `_session/steer` 发送 `{ sessionId, message }`，非文本返回 `unsupported`，空文本返回 `rejected`。
- **Qwen（`craft/midTurnSendNow` + `craft/drainMidTurnQueue`）**：更新 [createQwenAcpAdapter](../../../../packages/agent-runtime-qwen-acp/src/adapter.ts)，接入 Qwen 的拉取式运行中引导握手（`craft/midTurnSendNow` 通知 + 反向 `craft/drainMidTurnQueue` 请求处理器），追踪活跃 prompt 并在回合结束或关闭时拒绝未消费的引导请求。
- **Antigravity（`agy >= 1.5.0` 并发 `session/prompt`）**：在 [harness](../../../../packages/agent-runtime-acp/src/harness.ts)、[client](../../../../packages/agent-runtime-acp/src/client.ts) 与 [runtime](../../../../packages/agent-runtime-acp/src/runtime.ts) 中透传 `agentInfo` 并支持 `steersWithPrompt` 与 prompt 序号交接，避免上一条 prompt 的 `end_turn` 提前关闭当前回合；并在 [Antigravity 适配器](../../../../packages/agent-runtime-antigravity-acp/src/adapter.ts) 中实现 `antigravitySteersWithPrompt`（`>= 1.5.0`）。

## Alternatives considered

1. **仅根据 `invoke_subagent` 入参伪造摘要卡片**：被拒绝，用户会在右侧面板丢失子智能体的思考过程、工具调用、Token 用量与对话流；通过监听每会话 JSONL 转录文件可直接复用既有 ACP v1.35 子智能体投影管线。
2. **在 Renderer 为 Codex 原始工具名（`commandExecution`、`fileChange` 等）增加特判卡片**：被拒绝，会把 Codex 协议细节泄漏到 Renderer；在 `CodexSessionHost` 入口归一化为 `ExternalToolPresentation` 可直接复用共享 `ExternalTool` UI。
3. **每次账号探测启动 `qwen` CLI 子进程**：被拒绝，启动成本高且不稳定；直接读取 Qwen 的配置文件与凭证文件可在毫秒级准确判断登录状态。
4. **在 Grok 账号/额度探测中先检查本地 API Key 环境变量再读 ACP 返回**：被拒绝，宿主环境里的 API Key 会遮蔽 CLI 实际登录的 Grok 订阅/OAuth 会话状态。

## Consequences

- Antigravity `invoke_subagent`、Codex 工具卡片与子智能体、Qwen 账号/重登以及 Grok 2.x 账号/额度/子智能体全部通过共享的 `ExternalToolPresentation`、`data-agent-session-message`、`subagent_update` 与 `CliAuthOption` 契约工作，无前端特判。
- Antigravity 桥接依赖 CLI 的 `.system_generated/logs/transcript.jsonl` 格式，并在上游发送原生 `subagent_update` 时自动让位停用。
- Codex 子智能体水合依赖 `codex app-server` 支持 `thread/read`（`includeTurns: true`）；轮询定时器会在轮次结束或连接关闭时清理。

## Verification

- AC1 — Antigravity `invoke_subagent` 子智能体流：[antigravityProtocol.test.ts](../../../../src/main/ai/runtime/acp/__tests__/antigravityProtocol.test.ts) 验证了并行 `invoke_subagent` 关联、子转录流（`thinking`、`read_file`、`run_command`、`send_message`、`usage_update`、`DONE` / `SYSTEM_MESSAGE`）、UUID 校验及原生 `subagent_update` 让位停用。
- AC2 — Codex ChatGPT 登录态不被环境变量遮蔽：[launcher.test.ts](../../../../packages/agent-runtime-codex/tests/launcher.test.ts) 验证 `hasExplicitOpenAiEnvOverride: false` 在存在 shell `OPENAI_API_KEY` 时仍查询 `account/read`。
- AC3 — Codex 工具归一化与子智能体：[codexToolPresentation.test.ts](../../../../src/main/ai/runtime/codex/__tests__/codexToolPresentation.test.ts)、[codexSubagent.test.ts](../../../../src/main/ai/runtime/codex/__tests__/codexSubagent.test.ts)、[session.test.ts](../../../../packages/agent-runtime-codex/tests/session.test.ts)、[connections.test.ts](../../../../src/main/ai/runtime/__tests__/connections.test.ts)、[agentRightPaneProjection.test.ts](../../../../src/renderer/pages/agents/components/AgentRightPane/__tests__/agentRightPaneProjection.test.ts) 与 [ReportArtifacts.test.tsx](../../../../src/renderer/components/chat/messages/tools/agent/__tests__/ReportArtifacts.test.tsx) 验证全量 Codex 工具归一化（含 `fileChange` unified diff 与删除文件拆解）、`diffPaths`、`collabAgentToolCall` + `subAgentActivity`（`started` `parentToolCallId` 关联及带 `subagentType` 的可点击右侧面板投影）与 `thread/read` 子智能体投影。
- AC4 — Qwen 账号状态、终端重登与子智能体桥接：[qwenAccount.test.ts](../../../../src/main/ai/runtime/acp/__tests__/qwenAccount.test.ts)、[qwenSubagent.test.ts](../../../../src/main/ai/runtime/acp/__tests__/qwenSubagent.test.ts)、[launch.test.ts](../../../../src/main/services/codeCli/__tests__/launch.test.ts) 与 [LocalAgentLogin.test.tsx](../../../../src/renderer/pages/code/components/__tests__/LocalAgentLogin.test.tsx) 验证 OAuth / 订阅（含嵌套 `tokens`） / OpenAI 账号探测、`--auth-type` 终端启动、已登录态重新登录弹窗、`QWEN_RUNTIME_DIR` 目录解析以及 `agent-*.{meta.json,jsonl}` 子智能体投影与 `ToolCall` 标题升级。
- AC5 — Grok Build 2.x 协议与原生子智能体：[grokProtocol.test.ts](../../../../src/main/ai/runtime/acp/__tests__/grokProtocol.test.ts) 验证 ACP 优先的账号/额度探测（`_x.ai/account/usage` 与 1.x `_x.ai/billing` 回退）、非交互模型列表获取、`GrokSubagentBridge` 父子工具关联/子更新流/`_x.ai/subagent/cancel` 及端到端 `connectAcpStdio` 线协议桥接。
- AC6 — ACP 运行中引导适配器：[acpSteerAdapters.test.ts](../../../../src/main/ai/runtime/acp/__tests__/acpSteerAdapters.test.ts) 验证 OMP（`_session/steering`）、CodeBuddy（`session/steer`）、Kiro（`_session/steer` 纯文本与校验）、Qwen（`craft/midTurnSendNow` + `craft/drainMidTurnQueue`）以及 Antigravity（`agy >= 1.5.0` 并发 `session/prompt` 交接与 `< 1.5.0` 返回 `unsupported`）的线协议行为。

