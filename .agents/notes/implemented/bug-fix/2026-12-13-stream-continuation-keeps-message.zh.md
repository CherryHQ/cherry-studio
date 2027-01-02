# Agent Note: 续跑在第一个输出块之前结束时保留原来的消息

Status: implemented

[English](2026-12-13-stream-continuation-keeps-message.md) | 中文

## Problem

用户回应工具审批后，[PersistentChatContextProvider.ts](../../../../src/main/ai/streamManager/context/PersistentChatContextProvider.ts) 里的 `prepareContinueDispatch` 会把审批结果写进已存储的助手消息，把它设为 `pending`，然后开始续跑。续跑的 `PersistenceListener` 会把终止消息写回同一行（`assistantMessageId: anchor.id`）。即使没有消息，`MessageServiceBackend` 也会写入暂停或出错的终止状态（`canPersistEmptyTerminal`），所以这一行总会离开 `pending`。

[AiStreamManager.ts](../../../../src/main/ai/streamManager/AiStreamManager.ts) 只在第一个输出块到达时才设置 `exec.finalMessage`。如果用户在那之前停止了续跑，暂停结果里没有消息，存储后端就写入了 `parts: []`。如果提供方调用先失败了，比如网络错误或密钥无效，`ensureTerminalFinalMessage` 会构造一条空消息，再把错误块追加上去。两种情况下，这一行都丢掉了审批前已经生成的文本、思考内容和工具调用，只剩下一个错误块，或者什么都不剩。

## Decision

启动时，如果请求的最后一条消息就是锚点消息本身，也就是一条 id 与锚点相同、至少有一个部分的助手消息，`AiStreamManager` 就把它记为 `exec.resumedMessage`。在第一个输出块到达之前，它就是终止消息：暂停结果回退到它，`ensureTerminalFinalMessage` 也会先用它，而不是构造空消息。第一个输出块到达之后，`exec.finalMessage` 是累加器的消息，而累加器本来就是用这条恢复的消息作为起点的。

“至少有一个部分”这个条件排除了智能体会话的轮次，它们的请求以一条空的占位消息结尾。

## Alternatives considered

- 续跑没有消息就结束时，跳过终止写入：这一行会一直停在 `pending`，而且出错路径仍然需要原有的部分来追加错误。
- 启动时就把 `exec.finalMessage` 设为恢复的消息：把 `exec.finalMessage` 当作流输出来读的代码，会在还没有任何输出块时就读到它。比如本轮的 span 会把恢复的消息记成续跑的输出。

## Consequences

续跑在第一个输出块之前被停止或失败时，消息会保留之前的部分，状态变为暂停或出错。失败时还会追加错误块。和任何被中断的回复一样，没有完成的工具调用会被标记为已中断。已经产生输出块的续跑不受影响。

去掉暂停路径的回退，停止时清空消息的问题会重新出现。去掉 `ensureTerminalFinalMessage` 里的回退，启动失败时这个问题会重新出现。

## Verification

- 回归测试：`src/main/ai/streamManager/__tests__/AiStreamManager.test.ts` 在第一个输出块之前停止续跑，期望暂停结果带有恢复的消息的部分。修复前，暂停结果的 `finalMessage` 是 `undefined`。
- 回归测试：同一个文件让 `streamText` 在流开始前就抛错，期望出错结果带有恢复的消息的部分。修复前，它的部分是 `[]`。
