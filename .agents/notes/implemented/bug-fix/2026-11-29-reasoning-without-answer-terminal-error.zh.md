# Agent Note：推理有内容但无答案时以可重试错误结束

Status: implemented

[English](2026-11-29-reasoning-without-answer-terminal-error.md) | 中文

## 问题

Issue #19314 报告普通对话中 DeepSeek V4 Pro、DeepSeek Flash 变体与 Doubao Seed 2.1 Pro 在可见推理完成后正文保持空白，需用户重新生成。相关时段日志包含 `AI stream error`、`streamOpen IPC failed TOPIC_BUSY` 与 `net::ERR_CERT_DATABASE_CHANGED`，因果关系尚未确定。另一起记录出现 27 条只有思考部分的消息与空部分，且状态停留在 pending。

## 决策

携带推理内容但无用户可见答案的干净流结束属于终态错误，而非 `success`。共享判定收敛在 `@shared/data/types/uiParts` 的 `hasRenderableAnswer`（非空文本或可见工具/文件/数据卡片计为答案；纯推理永不计入；`step-start` / `source-*` 步骤边界、引用与隐藏 `data-*` 时间线标记如 `data-compaction-anchor`、`data-clear`、`data-knowledge-scope`、`data-agent-task-event`、`data-citation`、`data-conversation-reset`、`data-agent-session-fork` 及瞬态 `data-retry` 永不计入）与 `isReasoningWithoutAnswer`。`PersistenceBackend` 与渲染端判定均委托给它；共享的可重试 `emptyAnswerError`（`EmptyResponseError`，`streamStage: response-stream`，`isRetryable: true`，`providerErrorCategory: stream`，`i18nKey: empty_response_after_reasoning` / `empty_response` 并配有 `error.*` 本地化文案）保持唯一错误形态。`AiStreamManager.runExecutionLoop` 将推理无答案路由到 `onExecutionError`，不再走 `onExecutionDone`。`PersistenceListener.onDone` 对直接调用者应用相同兜底。无推理的空终态保持现有 `done` 路径，Agent 控制流不受影响。`useChatWriteActions` 与 `MessageService.resetAssistantForRetry` 共用同一 `hasRenderableAnswer` 判定，因此历史遗留纯推理 `success` 行（含 `step-start` 边界与空白文本）可经 `retryMessageId` 原位重试，而不会被判为 “not failed”。`ERR_CERT_DATABASE_CHANGED` 在 `NETWORK_ERROR_CODES.tls_cert` 中显式列出；现有 `ERR_CERT_*` 分类已将其映射为 `proxy`。

## 考虑过的替代方案

- 从 `reasoning_content` 解析工具调用：否决，该问题属于 Agent DSML 缺口（#19312，`deepseekDsmlParserPlugin` 仅处理文本），本修复应显式失败而非杜撰工具调用。
- 将完全空终态也视为错误：否决，Agent 控制流会以无部分关闭流，既有 `AiStreamManager` 契约期望 `done`；仅转换推理无答案。
- 将纯推理以 `success` 持久化并补空文本占位：否决，会保留本修复要消除的静默空白气泡。

## 影响

纯推理终态以 `error` 与 `data-error` 部分持久化，渲染错误块并支持重试，不再出现空白气泡。纯工具 Agent 终态、文件附件与空 Agent 控制终态仍为成功。历史遗留纯推理 `success` 行支持原位重试。证书数据库变更归类为可重试代理/TLS 证书失败。

## 验证

- Regression — `src/shared/data/types/__tests__/uiParts.test.ts`：共享 `hasRenderableAnswer` / `isReasoningWithoutAnswer`；`step-start`、`source-*` 与隐藏标记为空，工具/文件部分计为答案。
- Regression — `src/main/ai/streamManager/persistence/__tests__/PersistenceBackend.test.ts`：`hasRenderableAnswer`、`isReasoningWithoutAnswer` 与 `emptyAnswerError` 形态（含 `i18nKey`）；推理加 `step-start` 为空，工具/文件部分计为答案。
- Regression — `src/main/ai/streamManager/listeners/__tests__/PersistenceListener.test.ts`：含 `step-start` 边界的纯推理 `onDone` 以 `EmptyResponseError` 与 `i18nKey` 持久化为 `error`。
- Regression — `src/main/data/services/__tests__/MessageService.test.ts`：`resetAssistantForRetry` 对历史遗留纯推理 `success` 原位重试，对有可见答案的 `success` 仍拒绝。
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`：收窄为仅推理无答案后全部 185 项通过。
- Regression — `src/main/services/network/__tests__/probes.test.ts` 与 `src/shared/utils/__tests__/errorCategory.test.ts`：`ERR_CERT_DATABASE_CHANGED` 映射为 `tls_cert`/`proxy`。
- Regression — `src/renderer/utils/message/__tests__/partsHelpers.test.ts`、`src/renderer/pages/home/hooks/__tests__/useChatWriteActions.test.tsx`（含历史遗留纯推理原位重试）与 `src/renderer/services/aiTransport/__tests__/StreamDispatchService.test.ts`：渲染端判定与既有重新生成契约通过。
- Regression — 对全部改动源码执行 `pnpm exec oxlint`：干净。
