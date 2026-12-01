# Agent Note: Agent 会话持久化工具输出裁剪

Status: implemented

[English](2026-12-01-agent-session-persisted-tool-output-trim.md) | 中文

## Problem

Agent 会话将完整工具结果逐字存入消息 parts。某普通安装实测 10,151 条存储消息共计 1,122 MB，最大单条消息 15.8 MB，最大会话 398 条消息 / 303 MB。其中 `dynamic-tool.output` 占 82.8%，`Read` 占主导（7,081 次调用共 872.1 MB，平均约 126 KB）。打开此类会话会卡顿数秒，`listSessionMessages` 会耗尽内存（`SQLITE_NOMEM`，#23359）；长会话还会导致渲染进程/主进程崩溃（#24061）。[2026-11-08-agent-session-tool-output-storage](./2026-11-08-agent-session-tool-output-storage.md) 的旁路表拆分把消息体移出了列表路径，但 `agent_session_tool_output` 中仍存全文，存储无上限增长。

根本原因：chat 的 `MessageServiceBackend` 在终端写入前调用 `trimOversizedToolOutputs()`，而 `AgentSessionMessageBackend.persistAssistant` 直接写入 `finalMessage.parts`，未做裁剪。原生 Agent `Read` 输出（`dynamic-tool` 携带 `{ text, ... }`）没有注册 codec，也无法进入只处理纯字符串 / MCP 信封的 `trimWholeText`，因此保持全文。

## Decision

将持久化裁剪应用到 Agent 写入路径，与 chat 对齐：

- `AgentSessionMessageBackend.persistAssistant` 改为异步，在 `saveMessage` 前调用 `trimOversizedToolOutputs(parts, contextSettingsOverride)`（无按助手覆盖时取全局默认，阈值 50k）。`AgentSessionRuntimeService` 中的调用方（`settleFromNativeOutcome`、`closeEntry`）改为等待。
- 在 `trimToolOutputs.ts` 新增通用 `text` 字段裁剪通道，覆盖无注册 codec 的输出（原生 `Read`、`FsReadOutput { kind:'text', text }`）：超限 `text` 移入 FileManager 条目，骨架保留有界摘要（`entities` 形态，键为 `/text`）。已有 codec 通道与全文通道保持不变。
- `agentSessionMessageRoles` 新增 `'tool_output'`，配套迁移 `0045_mushy_squadron_supreme.sql`（重建 `agent_session_message_file_ref` 检查约束）。`replaceAgentSessionMessageFileRefsTx` 从 `$persistedToolOutput` 提取 blob 引用并写入 `tool_output` 引用，使裁剪后的 blob 不被 `delete_when_unreferenced` 清理——与 chat 的 `extractChatMessageFileRefs` 对齐。

本决策部分取代 [2026-11-08-agent-session-tool-output-storage](./2026-11-08-agent-session-tool-output-storage.md) 中“Agent-runtime 不用 FileManager blob”的结论。#24555 的实测数据（10–15 MB 消息、303 MB 会话）使持久化通道的权衡反转：传输旁路（`$deferredToolResult` + `agent_session_tool_output`）不变，裁剪信封仍经既有 `persistedToolOutput` + `toolResultRead` 路径膨胀。

## Alternatives considered

- **仅增大列表超时 / 分页**：拒绝，只掩盖主线程 SQLite + JSON 开销，未减少存储字节。
- **在本变更中回填 / 压缩存量 1.1 GB**：推迟，迁移内写 FileManager 需要断点续传与进度；新写入已受 bound，旧行仍可经延迟读取访问。
- **顺带剥离 `callProviderMetadata` / `resultProviderMetadata` 并限制 `reasoning.text`**：推迟为次要项（分别占 2.2% 与 7.0%）；元数据参与渲染/重放门控，推理重放状态须保留。工具输出占 82.8%，是主要矛盾。
- **旁路表直接存截断 JSON**：拒绝，重建会返回错误形态；`entities` 信封保留骨架标识，无需产生方 codec 即可膨胀。

## Consequences

- 超阈值的新 Agent 回合仅持久化头尾摘要加 FileManager blob；被裁剪调用不再撑大 `agent_session_tool_output`，`entityJsonBytes` 保持小体积。
- 裁剪 blob 由 `agent_session_message_file_ref(role='tool_output')` 钉住，直至所属消息删除；blob 缺失时经 `resolvePersistedToolOutput` 降级为摘要。
- 存量超大行不受影响，仍可经延迟读取访问；清理旧会话即可回收，压缩回填后续再做。
- `persistAssistant` 现为异步；直接调用方与测试均已改为等待。

## Verification

- Regression — `pnpm vitest run --project main src/main/ai/streamManager/persistence/__tests__/trimToolOutputs.test.ts`：原生 `Read { text }` 裁剪为带 `/text` blob 的 `entities`，原有 24 例仍通过。
- Regression — `pnpm vitest run --project main src/main/data/services/__tests__/AgentSessionMessageService.test.ts -t "tool_output ref"`：携带 `$persistedToolOutput` 的 Agent 消息写入一条 `tool_output` 引用。
- Regression — `pnpm vitest run --project main src/main/ai/agentSession/persistence/__tests__/AgentSessionMessageBackend.test.ts src/main/data/services/__tests__/LocalAgent.test.ts`：异步持久化下 7 + 9 通过。
- Regression — `pnpm vitest run --project main src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts src/main/ai/agentSession/__tests__/relocateSystemWorkspaces.test.ts src/main/ai/agentSession/__tests__/AgentSessionArchivePersistence.integration.test.ts`：异步改造后 141 通过。
- Regression — `pnpm db:migrations:check`：schema 与 0045 迁移一致。
