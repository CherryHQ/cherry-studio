# Agent Note: 保留网关工具调用的增量事件

Status: implemented

[English](2026-11-29-gateway-protocol-conversion.md) | 中文

## 问题

三个协议转换器都在参数完整后才发出客户端工具调用。模型为长文件生成内容时，Claude Code 可能一直显示回复进度。纯工具响应的 HTTP 和进程内传输也要等调用完整后才开始交付。

## 决策

上游 SDK 适配器在收到工具开始事件和参数分片时将其交付给网关。网关逐片转成客户端协议，首个工具语义事件即可启动响应。完整的 SDK 工具调用确认参数并关闭工具项。一次给出完整调用的提供商沿用同一条输出路径。Responses 保留消息项和并行工具历史的边界。

## 考虑过的替代方案

- 参数验证完成后才显示工具进度，会让长生成期间的工具继续不可见。
- 参数完整后替换已发出的分片，会给按增量拼接参数的客户端发送相互矛盾的输入。

## 后果

客户端可以在工具可执行前显示等待中的工具。参数完整后不能静默替换已发送的字节。Responses 请求通过请求体携带历史。

## 验证

- Regression — `proxyStream.stream.test.ts` 和 `objectStream.startup.test.ts` 在上游暂停且参数尚未完整时观察到工具分片。`anthropicAgent.integration.test.ts` 验证了 Chat SSE 上游到 Anthropic SDK 的相同交付时序。
- Regression — `openResponsesPatch.test.ts` 验证通用 Responses SDK 在收到完整工具项前交付首个分片。
- Regression — `protocolFidelity.test.ts`、`emptyThinkingReplay.serialization.test.ts` 和请求转换器测试覆盖响应项顺序和引用、原生停止序列、带签名的空思考、JSON Schema 及附件。
