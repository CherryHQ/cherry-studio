# Agent Note: AssetFeed 内置嵌入与重排序提供商

Status: proposed

[English](2026-11-29-assetfeed-built-in-provider.md) | 中文

## Problem

AssetFeed 通过兼容 OpenAI 的 API 提供一个嵌入模型和一个重排序模型。目前用户要在知识库中使用它们，必须自建自定义提供商，并手动填写基础 URL、两个模型 ID 和 API 密钥。没有内置预设来规定 Cherry Studio 应使用哪些端点、模型 ID 和能力。

## Proposal

添加仅限全球版的 `assetfeed` 提供商，名称为 AssetFeed，用于知识库的嵌入和重排序。API 密钥从 https://assetfeed.com/api-keys 获取，并以 `Authorization: Bearer <key>` 发送。

- 连接：一个 `openai-chat-completions` 端点配置，适配器族为 `openai-compatible`，基础 URL 为 `https://api.assetfeed.com/api/v1/models`。该路径已包含 `/v1/`，因此 `formatApiHost` 不会改动它。已有的 OpenAI 兼容 SDK 路径会在此基础 URL 下解析为 `POST /embeddings` 和 `POST /rerank`。
- 模型：新增 `assetfeed` 创建者，手工列出 `assetfeed-embed-v1`（能力 `embedding`）和 `assetfeed-rerank-v1`（能力 `rerank`）。提供商通过 `apiModelId` 将它们映射为请求 ID `assetfeed/assetfeed-embed-v1` 和 `assetfeed/assetfeed-rerank-v1`。声明能力可使两个模型不出现在聊天模型选择器中。创建者使用专属的 `idPrefixes` 值 `assetfeed`。
- 模型列表：`modelListSource: 'registry'`。位于 `https://api.assetfeed.com/api/v1/models/models` 的公开列表还会返回一个 OCR 模型，而本提案不暴露它，因此由注册表恰好提供上述两个模型。
- 嵌入约定：请求体为 `{model, input, dimensions?, encoding_format?, input_type?}`。API 支持 1024、512 和 256 三种输出维度，每次请求最多 64 个输入，查询在 512 个 token 处截断，文档在 1024 个 token 处截断。Cherry Studio 不发送 `dimensions`；知识库表单记录的是 `useEmbeddingDimensions` 中已有的单文本探测所返回的维度。本提案不添加维度控件。
- 重排序约定：请求体为 `{model, query, documents, top_n}`，响应为 `{results: [{index, relevance_score}]}`，与 `packages/ai-sdk-provider` 中 `OpenAICompatibleRerankingModel` 已有的发送和解析方式一致。API 最多接受 100 个文档，每个文档在 4096 个 token 处截断。
- 元数据：`website.apiKey` (https://assetfeed.com/api-keys), `website.docs` (https://assetfeed.com/models/embeddings), `website.models` (https://assetfeed.com/models), `website.official` (https://assetfeed.com), 以及 AssetFeed 徽标。
- 不在范围内：OCR（`assetfeed/assetfeed-ocr-v1`，带图片内容的 `POST /chat/completions`）。Cherry Studio 没有可放置聊天式 OCR 模型的位置：图片转文字由 `src/main/features/fileProcessing/processors/registry.ts` 中固定的处理器完成。新增此类入口需另立 Spec。AssetFeed 的其他服务（AI 检测器、分类器、MCP 服务器）同样不在范围内。
- 不提议新增运行时、适配器族、端点类型、存储结构或目录生成器改动。实现只涉及注册表源文件 `packages/provider-registry/src/creators/assetfeed.ts` 和 `src/providers/assetfeed.ts` 以及徽标；`data/*.json` 通过重新生成得到，不手工编辑。

来源：[嵌入模型](https://assetfeed.com/models/embeddings), [重排序模型](https://assetfeed.com/models/reranker)。实施时应重新核实这些外部事实。

## Alternatives considered

自定义的 OpenAI 兼容提供商已经可用，但不易发现，且需要手动填写模型 ID。把 OCR 模型作为聊天模型暴露，会让它出现在聊天选择器中，却没有图片转文字的语义。由 API 提供模型列表同样会带入该 OCR 模型。AssetFeed 的端点已经符合 OpenAI 兼容的嵌入和重排序格式，因此不需要专用适配器族；采用 Voyage 式的 `defineProvider` 加自定义 `adapterFamily` 也因同样原因被否决。

## Acceptance criteria

- AC1 — 全球版列出 AssetFeed，基础 URL 为 `https://api.assetfeed.com/api/v1/models`，包含上述 API 密钥、文档和模型链接，且恰好有这两个模型；其他版本和提供商保持不变 (verification: unit)
- AC2 — `assetfeed/assetfeed-embed-v1` 解析为 `embedding` 能力，`assetfeed/assetfeed-rerank-v1` 解析为 `rerank` 能力，请求 ID 准确，且均不带聊天能力 (verification: unit)
- AC3 — 使用该嵌入模型创建的知识库会记录探测到的维度，索引时每次嵌入请求的输入不超过 64 个，包括 10 块索引批次之外的其他调用方 (verification: unit)
- AC4 — 使用该重排序模型的知识库搜索会向 `/rerank` 发送 `{model, query, documents, top_n}`，并按 `relevance_score` 对结果排序 (verification: unit)
- AC5 — 提供商设置和模型选择器中，AssetFeed 的徽标、显示名称及生成的目录消费端保持一致 (verification: renderer)
- AC6 — 使用测试密钥的真实隔离桌面会话可为一份小文档建立索引并完成启用重排序的搜索，日志和验证证据中不含密钥 (verification: Electron)
- AC7 — 在实施基线上通过受影响的 provider-registry 检查，重新生成的数据与源文件一致 (verification: unit)

## Risks

AI SDK 的 OpenAI 兼容嵌入模型默认每次调用批量处理 2048 个输入，而 AssetFeed API 只接受 64 个。索引任务每次发送 10 个块，但实现必须限制其他调用方，或为该提供商设置单次调用上限，否则大请求会被拒绝。超过 1024 个 token 的文档会被 API 截断，因此高于该值的分块设置会悄悄丢失文本。上述外部事实可能变化，它们来自 AssetFeed 的公开文档，实施时必须重新核实。AssetFeed API 需要密钥，因此 AC6 需要 AssetFeed 提供测试密钥，无法在 CI 中运行。实施 PR 之前须先获得上游对本 Spec 精确提交的批准；本说明不声明已获批准。
