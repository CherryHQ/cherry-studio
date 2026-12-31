# Agent Note: 隔离超长 L3 脱敏输入并预热本地推理进程

Status: implemented

[English](2026-12-30-redaction-l3-batch-resilience.md) | 中文

## Problem

[隐私脱敏契约](../feature/2026-12-23-privacy-redaction.md)会在同一次 L3 ONNX NER 批处理中发送可读的 `system`、`instructions`、`user`、`assistant` 和 `tool` 文本。拥有超长系统提示词的智能体（例如超过 20,000 字符）会触及 `MAX_INPUT_CHARS = 6,000` 或 6 个滑动窗口的 token 上限。由于 worker 在遇到第一条超限文本时直接抛错，整批推理失败，短用户消息丢失 L3 检测，且输入预算拒绝被计入 3 次失败 / 30 秒熔断。同时，60 秒空闲回收加上缺少启动预热导致 150 ms 调用预算下反复出现冷启动 `model_timeout`，将系统提示词排在用户消息之前也会饿死用户文本的扫描。

## Decision

在共享协议中导出 `REDACTION_MAX_INPUT_CHARS = 6_000`，为请求增加可选 `budgetMs`，为结果增加 `skippedIndices` 和 `timedOut`。在 `RedactionService` 的 IPC 调用前预过滤超过 `REDACTION_MAX_INPUT_CHARS` 的条目，并在 `inferenceRedactionHandlers.ts` 内对超长字符或超窗口条目按单条跳过并写入 `skippedIndices`，不再抛错；保留真正的模型、对齐和 logits 异常抛错，以便硬件回退和宿主熔断继续捕获异常 worker。

在 `privacyRedaction.ts` 中按优先级排序待扫描条目（`user` 最新优先，其次 `assistant`/`tool`，最后 `system`/`instructions`）。传入小于调用方超时的合作式 `budgetMs`，让 worker 在条目或窗口边界停止并返回已完成实体、`timedOut: true` 与剩余非空索引 `skippedIndices`。单条跳过与合作式部分结果不计入熔断失败次数。

保持既有失败契约不变：L1 与 L2 仍全量扫描所有文本；`fail-open` 保留已完成 L3 命中并记录 `degraded`（`model_failed` 或 `model_timeout`）；`fail-closed` 抛出 `RedactionBlockedError`。将 `redactionInferenceProcess.idleTimeoutMs` 延长至 10 分钟，并在 `RedactionInferenceService.onReady()` 及 `feature.redaction.settings` 变更时触发去重的后台 `warmup()`（`texts: []`），预热失败不计入熔断。

## Alternatives considered

提高 `MAX_INPUT_CHARS` 或在 CPU 上放开滑动窗口数量会导致 20k+ 字符提示词远超 150 ms 延迟预算。静默忽略超限条目而不标记降级会掩盖 `fail-open` 下的部分覆盖并破坏 `fail-closed` 保证。对系统提示词跳过全部检测层会违反[按请求隔离契约](2026-12-25-redaction-request-isolation.md)对系统指令执行 L1/L2 扫描的要求。

## Consequences

包含超长系统提示词的请求在 `fail-open` 模式下仍会记录 `degraded`，在 `fail-closed` 模式下仍会拦截，但同一请求中的短用户消息能正常完成 L3 检测且不再触发 30 秒熔断。将约 39 MB 的 worker 进程保持热驻留 10 分钟，以少量空闲内存换取避免对话轮次间反复冷启动超时。

## Verification

- Regression — `inferenceRedactionHandlers.test.ts` 覆盖混合超长字符/token 批次、合作式 `budgetMs` 部分返回、空批次预热及非法模型输出的持续拒绝。
- Regression — `inferenceProcess.test.ts` 验证脱敏推理进程 10 分钟空闲生命周期。
- Regression — `RedactionInferenceService.test.ts` 验证合作式 `budgetMs`、部分结果不触发熔断、预热去重以及 `onReady()` / 配置切换触发预热。
- Regression — `privacyRedactionFeature.test.ts` 复现 22k 字符超长系统提示词与短用户文本场景，检查优先级排序与部分超时结果、非法 `skippedIndices` / `timedOut` 校验、`fail-closed` 拦截和日志脱敏。
- Regression — `engine.test.ts` 确认 L1/L2 扫描与重叠规则不受影响。
- Regression — 真实 `astrlink-guard-int8` ONNX CPU 实测（合成 21,927 字符系统提示词 + 短中文用户句）：冷启动预热 213.7 ms，worker 直调 12.3 ms（`skippedIndices: [0]`，人名置信度 0.996），连续 4 轮耗时 1.7–6.5 ms 且零熔断。
- Regression — macOS 实时 Electron dev 验证确认 `[inference.redaction#1]` 在 `onReady()` 时自动拉起并于 51 ms 内 ready，连续 4 次长系统提示词智能体请求记录 `skippedCount: 1`，无 `model_timeout` 或熔断触发。
