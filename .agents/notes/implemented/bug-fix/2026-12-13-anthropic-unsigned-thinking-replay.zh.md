# Agent Note: 回放前丢弃没有签名的 Anthropic 思考内容

Status: implemented

[English](2026-12-13-anthropic-unsigned-thinking-replay.md) | 中文

## Problem

Claude 在流式输出时先发思考块的文本，最后才发 `signature_delta`。如果用户在签名到达之前停止了回复，存下来的助手消息里会留下一个有文本、但没有 `anthropic` 提供方元数据的 reasoning 部分。如果这次回复还没有输出其他内容，这条消息里就只有这个 reasoning 部分。

下一轮请求时，[messageRules.ts](../../../../src/main/ai/messages/messageRules.ts) 的 `toModelMessages` 保留了这个部分，因为它只丢弃空白的 reasoning。随后 `@ai-sdk/anthropic` 会丢弃既没有 `signature` 也没有 `redactedData` 字段的 reasoning，于是请求里出现了一条 `content: []` 的助手消息。Anthropic 只允许最后一条助手消息内容为空，其他任何消息内容为空都会被拒绝。这个话题之后的每一轮都会带上同样的历史并失败，直到用户删除或重新生成那条被停止的回复。

## Decision

在 Anthropic Messages 路径上（`preserveEmptyAnthropicThinking`），如果某个 reasoning 部分会被 SDK 丢弃，也就是既没有 `signature` 字段也没有 `redactedData`，`toModelMessages` 就提前丢弃它。之后没有任何部分的轮次会被移除，前后两条用户消息合并。空的助手文本原本就是这样处理的。

编辑思考内容后，渲染进程会把提供商元数据替换成 `cherry.editedReasoningReplay: 'think'` 标记。保留这段内容，以便将它作为 `<think>` 文本回放。

继续执行当前轮次的工具调用时，保留绑定了路由的思考内容。用户选中的模型可能是 Anthropic，实际发起工具调用的却是备用模型。[重试逻辑](../../../../src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts) 需要根据绑定信息把结果发回该备用模型。如果原路由不可用，就在发送请求前停止。

## Alternatives considered

- 转换之后像 `ensureNonEmptyAssistantContent` 处理 Gemini 那样，把空轮次替换成 `...` 文本：这个检查得预判 Anthropic SDK 在转换后会丢弃哪些 reasoning 部分。而且它会给模型发一条虚构的回复，而现有的空白文本规则是直接移除这一轮。
- 在存储流式结果时就丢弃没有签名的 reasoning：用户会丢失界面上显示的那段未完成的思考，而且其他提供方可以回放没有签名的 reasoning。

## Consequences

这个检查与 SDK 自己的判断一致（`signature != null`、`redactedData != null`），所以只影响 SDK 本来就会丢弃的 reasoning。有文本但签名为空字符串的思考块仍然照常发送，和以前一样。

去掉这一步丢弃，话题卡死的问题会重新出现。去掉对编辑过的 reasoning 的例外，用户修改过的思考内容在 Claude 上会被悄悄丢掉。

## Verification

- 回归测试：`src/main/ai/messages/__tests__/messageRules.anthropicSerialization.test.ts` 通过本地回环的 Anthropic 端点，回放一个只含无签名 reasoning 的轮次，期望请求中只有一条合并后的用户消息。修复前，请求中带有 `{ "role": "assistant", "content": [] }`。
- 回归测试：同一个文件回放带有标记、没有签名的编辑过的 reasoning，期望它以 `<think>` 文本发送。去掉标记检查后，这个测试失败。
- 回归测试：流式测试会核对 `Agent.stream` 返回的下一条回复。用户批准工具调用后，只有原备用模型会收到加密的思考内容和工具结果。如果该模型不可用，调用方会收到 `ToolContinuationRouteError`，应用不会发送请求。
