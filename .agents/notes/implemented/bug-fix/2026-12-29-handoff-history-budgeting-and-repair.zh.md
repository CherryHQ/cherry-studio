# Agent Note: 加固上下文交接预算、compaction 检查点与旧库超大参考上下文自愈

Status: implemented

[English](2026-12-29-handoff-history-budgeting-and-repair.md) | 中文

## Problem

`readSessionHistory` 的跨 Agent 与新上下文交接原先使用固定 100,000 字符上限，既不感知目标模型上下文窗口大小，也忽略中文/JSON token 膨胀；序列化采用黑名单透传，泄漏了 `providerMetadata`、`thinkingSignature` 和 UI 噪音；未截断超长 tool `input` 与 `reasoning`，将历史 `FileUIPart`（含内联 base64）原样重放；在截断前全量水合所有延迟工具输出；单轮超出剩余预算时直接丢弃最新一轮；遇到缺失 `errorText` 的失败工具 part 时崩溃（#27516）；且未复用已完成的 compaction 检查点摘要。同时，旧版 Pi Durable 会话若已写入超过模型窗口 50% 的 `cherry.reference-context` 条目，会既无法继续发送消息，也无法找到 `/compact` 切分点（#27052、#27058）。

## Decision

1. **远端计数 + 本地 BPE 兜底的动态 token 预算**：`readSessionHistory` 按 `min(maxTokens = 16_000, 25% contextWindow)`（delta 模式额外按原生上下文 80% 压缩阈值余量收紧）以 token 为单位控制交接预算。发生裁切或超过预算 50% 时，通过 `src/main/ai/tokens/remoteTextCount.ts` 优先调用官方远端计数接口（Anthropic `/v1/messages/count_tokens`、Gemini `:countTokens`、OpenAI Responses `/v1/responses/input_tokens`，5s 超时），失败或不支持时回退至主进程内置 `o200k_base` BPE 分词器（`loadGptO200kTokenizer()`）。
2. **严格 part 白名单、附件仅路径引用、懒水合与「保头+略中+保尾」截断**：`serializeHistoryRow` 仅白名单保留模型必需的 part（`text`、头尾截断的 `reasoning`、仅路径/元数据的 `file`、`scheduled-run-report`，以及头尾截断 `input`/`output` 且做 `errorText` 守卫的工具调用）。历史附件仅在文本中提供文件路径引用，不再向 `context` 重放原始 `FileUIPart`。延迟工具输出改为从尾部按需懒水合；单字段、单超大轮次与多轮切片均统一保留头尾、省略中间，确保最新一轮不被整轮丢弃。
3. **复用 compaction 检查点**：当 `data-clear`（或 delta 模式 `afterMessageId`）之后的有效历史切片包含 `status === 'done'`、非 `in-loop` 且 `summary` 非空的 `data-compaction-anchor` 时，将压缩前的历史折叠为 `[Compacted conversation summary]`，仅序列化锚点之后的内容（turn-start 自动压缩时保留触发本轮的 user 消息）。无摘要的锚点保持回退至常规预算截断，不丢弃既有上下文。
4. **Pi Durable 旧库自愈**：`packages/agent-runtime-pi-durable/src/runtime.ts` 的 `repairOversizedReferenceContext` 在 `compact()` 与主线程 `submitTurn()` 前仅扫描最新 compaction 边界之后的活跃条目；仅当活跃上下文超过模型窗口 50% 时，才通过 append-only `ContextEdit`（`cherry.reference-context-repair`，`action: 'replace'`）对超标 `cherry.reference-context` 做头尾精简，健康会话的前缀与 KV Cache 保持完全不变。

## Alternatives considered

继续使用固定字符上限或粗略 `chars / 4` 估算会在 16K–32K 小窗口与中文/JSON 场景下严重低估 token，又在大窗口上过度截断。继续重放原始历史 `FileUIPart` 会放大请求体积并导致跨 runtime 重复解码 base64，改为路径引用后 Agent 可按需读取。无条件改写 Pi Durable 历史或截断健康参考条目会每轮破坏服务商 KV Cache，而按 50% 阈值触发的 append-only `ContextEdit` 既能救活卡死会话又零影响健康前缀。

## Consequences

新交接在 16K–1M 各类模型窗口下均稳定可控，消除 `#27516` 崩溃，有 compaction 摘要时可显著缩减交接体积，并在跨 Agent 往返中通过 append-only `syncDelta` 保住原生 KV 前缀缓存。旧版超大 Pi Durable 会话在下次提交或 `/compact` 时自动脱困。历史图片仅传递文件路径与元数据而非原始像素字节，若目标 Agent 需要看图需按路径读取文件。

## Verification

- Regression — `src/main/ai/tokens/__tests__/remoteTextCount.test.ts`：覆盖 Anthropic、Gemini、OpenAI Responses 远端计数及异常/不支持协议时回退本地 `o200k_base` BPE。
- Regression — `src/main/ai/agentSession/__tests__/sessionHistory.test.ts`：覆盖动态窗口与 delta 余量预算、严格 part 白名单、`#27516` 缺失 `errorText` 守卫、路径引用附件、懒水合、单轮/多轮保头尾略中间，以及 compaction 检查点复用与回退。
- Regression — `packages/agent-runtime-pi-durable/tests/runtime.test.ts`：覆盖超标旧 `cherry.reference-context` 在 `compact()` 与 `submitTurn()` 时的 append-only `ContextEdit` 自愈，以及健康前缀零改动。
- Regression — `src/main/ai/agentSession/__tests__/handoffAudit.aimock.integration.test.ts`：覆盖 Pi Durable、真实 Claude Code CLI 与 Local ACP 对接 `@copilotkit/aimock` 的 13 个真实 harness 审计用例，实测验证 token 预算、请求字节数、KV 前缀命中率、`#27052` 自愈与 compaction 检查点。
