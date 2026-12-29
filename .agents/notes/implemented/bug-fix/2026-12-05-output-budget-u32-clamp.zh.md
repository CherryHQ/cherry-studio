# Agent Note: 输出 token 预算永不超过 u32 线路范围与模型上限

Status: implemented

[English](2026-12-05-output-budget-u32-clamp.md) | 中文

## Problem

`deepseek:deepseek-flash` 的 Work 会话在生成前被 HTTP 422 拒绝：`max_tokens: invalid value: integer 9999998385071, expected u32`（#26372）。该数字不是模型上限、供应商上限，也不是合理的用户输入。此前 Responses 链路曾把 `Number.MAX_SAFE_INTEGER` 作为 `max_output_tokens` 发出（#22504），DeepSeek 对超过模型上限的值也会返回 `valid range [1, 393216]`（#22197）。

此前每一层都信任输入：助手编辑器允许到 `Number.MAX_SAFE_INTEGER`，`AssistantSettingsSchema.maxTokens` 没有上界，`resolveRequestedMaxOutputTokens` 原样返回覆盖值/自定义参数/助手上限，`buildAgentParams`/`gatewayModelBinding`/自定义 body 透传直接上送，`outputTokenRetry` 只识别带上限数字的措辞（不识别 `expected u32`），`classifyErrorCategory` 把 422 归为 `unknown`，导致会话只显示通用失败，看不到供应商原文。

## Decision

- 新增 [`outputBudget`](../../../../src/shared/utils/outputBudget.ts) 作为统一契约：`MAX_OUTPUT_TOKENS_WIRE_VALUE = 4294967295`；`resolveOutputBudgetCeiling()` 优先使用可用的模型 `maxOutputTokens`，否则回退到线路最大值；`clampOutputBudget()` 按 `min(模型上限, u32)` 裁剪，缺失/非法/非正数返回 `undefined`；`clampWireOutputBudget()` 在没有模型行时裁剪原始 body 值。
- [`resolveOutputReservation`](../../../../src/main/ai/contextBuild/resolveOutputReservation.ts) 对 `resolveRequestedMaxOutputTokens()` 的每条返回路径（调用级覆盖、自定义参数、已启用的助手上限、Anthropic 默认值）按模型上限/线路最大值裁剪并打 warn 日志。显式助手上限在上限以内仍可越过 Anthropic 窗口保留位，但不再超过上限。
- [`buildAgentParams`](../../../../src/main/ai/runtime/aiSdk/params/buildAgentParams.ts) 对推理 `maxTokens` 输入、`adjustMaxOutputTokensForReasoning()` 之后的最终 `maxOutputTokens`，以及 `applyCallOverrides()` 合并值做裁剪。
- [`gatewayModelBinding`](../../../../src/main/ai/runtime/piDurable/gatewayModelBinding.ts) 对 pi-durable `maxTokens`（`model.maxOutputTokens ?? 8192`，回退 `8192`）做裁剪。
- [`customParamsFetch`](../../../../src/main/ai/runtime/aiSdk/params/customParamsFetch.ts) 对快照与合并后线路 body 中的 `max_tokens`/`max_completion_tokens`/`max_output_tokens` 做清洗（非法值直接删除，由供应商默认值生效）；Chat 链路在跳过包装前同时检查 completion/output 关键字。
- [`outputTokenRetry`](../../../../src/main/ai/runtime/aiSdk/retry/outputTokenRetry.ts) 识别 `expected u32` 反序列化失败：超过线路最大值时先修复到 `4294967295`（之后 DeepSeek `[1, 393216]` 这类供应商/模型上限会走既有的上限模式继续修复），否则减半。
- [`errorCategory`](../../../../src/shared/utils/errorCategory.ts) 把 422 归为 `bad_request`，被拒绝的请求体带着供应商原文与供应商设置恢复入口展示，不再落入 `unknown`。
- [`assistant`](../../../../src/shared/data/types/assistant.ts) 把 `AssistantSettingsSchema.maxTokens` 上限钉到线路最大值；助手编辑对话框的数字输入 max 从 `Number.MAX_SAFE_INTEGER` 改为同一常量。

相关：[OpenRouter 剩余额度 note](../../archived/bug-fix/2026-12-03-openrouter-insufficient-credit-max-tokens.md) 拥有同一批文件中的 402 可负担额度重试与 quota 诊断；本 note 拥有正交的线路格式/模型上限裁剪与 422 修复。

## Alternatives considered

- 超出上限时直接省略字段而不裁剪：不采用，显式用户/调用方上限带有明确意图（如长输出）；裁剪保留了可发送的最大预算。
- 保留显式助手上限不裁剪以维持旧的窗口保留位绕过行为：不采用，超过模型上限（或 u32）的脏数据永远无法成功；上限以内的值仍可绕过窗口保留位。
- 对所有 422 都重试：不采用，非预算类 422（如 schema 错误）会被误带入预算修复循环；仅带输出 token 字段的 `expected u32` 形态才修复。
- 为 u32 失败新增错误分类：不采用，根因仍是请求被拒绝；沿用 `bad_request` 大类并保留供应商原文即可，同时不破坏现有看板（与 request-body parse note 的理由一致）。

## Consequences

被保护链路上的请求，`max_tokens`/`max_completion_tokens`/`max_output_tokens` 永不超过 `min(模型上限, u32)`；非法值省略字段，由供应商默认值生效。u32 拒绝现在会先向可发送预算修复一次；仍失败时按 `bad_request` 展示供应商原文。超过线路最大值的已存助手上限会被 schema 拒绝，并由既有的表单归一化修复为默认值。

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/outputBudget.test.ts src/shared/utils/__tests__/errorCategory.test.ts src/main/ai/contextBuild/__tests__/resolveOutputReservation.test.ts src/main/ai/contextBuild/__tests__/resolveOutputReservation.u32.test.ts src/main/ai/runtime/aiSdk/params/__tests__/customParamsFetch.test.ts src/main/ai/runtime/aiSdk/params/__tests__/customParamsFetch.u32.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/outputTokenRetry.u32.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/createRetryableWrap.test.ts src/main/data/api/handlers/__tests__/assistants.test.ts`：339 通过，覆盖 `9999998385071 -> 393216`、`MAX_SAFE_INTEGER -> u32 max` 裁剪与 u32 重试修复。
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts src/renderer/utils/__tests__/errorClassifier.test.ts src/shared/utils/__tests__/errorCategory.test.ts src/renderer/utils/resourceCatalog/__tests__/assistantForm.test.ts`：649 通过。
- Regression — `pnpm vitest run src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx -t "normalizes unsafe max tokens"`：1 通过；`-t "preserves newer assistant edits"`：2 通过（整文件运行在负载下命中无关的 20s worker 超时）。
- Regression — `pnpm vitest run src/main/ai/utils/__tests__/modelParameters.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/insufficientCreditRetry.test.ts`：通过（2 文件，同上整文件超时备注）。
- Regression — `pnpm exec oxlint <全部变更源码与测试文件>`：干净。
