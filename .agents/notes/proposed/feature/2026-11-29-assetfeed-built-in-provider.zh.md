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
- 嵌入约定：请求体为 `{model, input, dimensions?, encoding_format?, input_type?}`。API 支持 1024、512 和 256 三种输出维度，每次请求最多 64 个输入。Cherry Studio 不发送 `dimensions`；知识库表单记录的是 `useEmbeddingDimensions` 中已有的单文本探测所返回的维度。本提案不添加维度控件。
- 批量上限：AI SDK 的 OpenAI 兼容嵌入模型按每次调用 2048 个输入拆分。对 AssetFeed，每次调用上限必须在所有嵌入路径（索引、查询、维度探测、健康检查）上都是 64，通过模型的 `maxEmbeddingsPerCall` 或等效包装来设置，而不是只在知识库索引任务中限制。
- 查询与文档模式：`input_type` 取值为 `"query"` 或 `"document"`，默认值为 `"document"`。目前 `AiService.embedMany` 不传任何提供商选项，而 SDK 的 OpenAI 兼容嵌入模型只转发 `dimensions` 和 `user`，所以知识库搜索会以文档模式嵌入查询。这样可以工作，但并非预期的检索模式。最小的钩子是：为 `AiEmbedRequest` 添加可选的 `inputType`，由 `embedKnowledgeQuery` 设为 `query`（索引保持默认值），再由仅用于 AssetFeed 的提供商设置 `fetch` 包装把它从单次调用的请求头移到 JSON 请求体中的 `input_type`。如果评审者不希望添加该钩子，查询仍使用文档模式，并去掉 AC5。SDK 的行为依据其文档所列选项得出，实施时必须对照所安装的版本确认。
- 截断：已发布的 API 页面说明，过长的输入会被截断而不是被拒绝。嵌入方面，超过 512 个 token 的查询和超过 1,024 个 token 的文档会被截断 (https://assetfeed.com/models/embeddings/api). 重排序方面，超过 1,024 个 token 的查询和超过 4,096 个 token 的文档会被截断 (https://assetfeed.com/models/reranker/api). 这两个页面同样给出了每次请求的上限：嵌入为 1 到 64 个文本，重排序最多 100 个文档。
- 重排序约定：请求体为 `{model, query, documents, top_n}`，响应为 `{results: [{index, relevance_score}]}`，与 `packages/ai-sdk-provider` 中 `OpenAICompatibleRerankingModel` 已有的发送和解析方式一致。API 每次请求最多接受 100 个文档。知识库搜索最多发送 100 个候选：保留向量搜索中最靠前的 100 条，并在一次请求中交给重排序，其余结果不进入重排序后的列表。不采用分批，因为不同请求给出的分数不保证可比。
- 元数据：`website.apiKey` (https://assetfeed.com/api-keys), `website.docs` (https://assetfeed.com/models/embeddings), `website.models` (https://assetfeed.com/models), `website.official` (https://assetfeed.com), 以及 AssetFeed 徽标。
- 注册：提供商和创建者必须添加到两个静态目录索引中，即 `packages/provider-registry/src/creators/index.ts`（导入并添加条目，与 `voyage` 相同）和 `packages/provider-registry/src/providers/index.ts`（导入并添加条目，与 `p_voyageai` 相同）。Agent Note 目录没有需要更新的索引文件；本说明按现状即可通过文档索引和配对检查。
- 不在范围内：OCR（`assetfeed/assetfeed-ocr-v1`，带图片内容的 `POST /chat/completions`）。Cherry Studio 没有可放置聊天式 OCR 模型的位置：图片转文字由 `src/main/features/fileProcessing/processors/registry.ts` 中固定的处理器完成。新增此类入口需另立 Spec。AssetFeed 的其他服务（AI 检测器、分类器、MCP 服务器）同样不在范围内。
- 不提议新增运行时、适配器族、端点类型、存储结构或目录生成器改动。文件范围与 AC4 至 AC7 一致：`packages/provider-registry/src/creators/assetfeed.ts`、`src/providers/assetfeed.ts` 以及两个索引文件 `src/creators/index.ts` 和 `src/providers/index.ts` (AC1、AC7)；`src/main/ai/AiService.ts`（`AiEmbedRequest` 上可选的 `inputType`，以及 `embedMany` 中 AssetFeed 专用的包装，把输入按每批 64 个拆分，AC4 和 AC5）；`src/main/ai/provider/config.ts`（AssetFeed 提供商设置，包含写入 `input_type` 的 `fetch` 包装，AC5）；`src/main/features/knowledge/pipeline/indexing/embed.ts`（`embedKnowledgeQuery` 设置 `query`，AC5）；`src/main/features/knowledge/pipeline/indexing/rerank.ts`（100 个候选的上限，AC6）；渲染进程中现有提供商图标位置里的 AssetFeed 徽标 (AC7)；以及每个被改动文件旁的测试。`data/*.json` 通过重新生成得到，不手工编辑。

来源：[嵌入模型](https://assetfeed.com/models/embeddings), [重排序模型](https://assetfeed.com/models/reranker)。实施时应重新核实这些外部事实。

## Alternatives considered

自定义的 OpenAI 兼容提供商已经可用，但不易发现，且需要手动填写模型 ID。把 OCR 模型作为聊天模型暴露，会让它出现在聊天选择器中，却没有图片转文字的语义。由 API 提供模型列表同样会带入该 OCR 模型。AssetFeed 的端点已经符合 OpenAI 兼容的嵌入和重排序格式，因此不需要专用适配器族；采用 Voyage 式的 `defineProvider` 加自定义 `adapterFamily` 也因同样原因被否决。

## Acceptance criteria

- AC1 — 全球版列出 AssetFeed，基础 URL 为 `https://api.assetfeed.com/api/v1/models`，包含上述 API 密钥、文档和模型链接，且恰好有这两个模型；其他版本和提供商保持不变 (verification: unit)
- AC2 — `assetfeed/assetfeed-embed-v1` 解析为 `embedding` 能力，`assetfeed/assetfeed-rerank-v1` 解析为 `rerank` 能力，请求 ID 准确，且均不带聊天能力 (verification: unit)
- AC3 — 使用该嵌入模型创建的知识库会记录探测到的维度 (verification: unit)
- AC4 — AssetFeed 的每条嵌入路径（索引、查询、维度探测、健康检查）都由 `AiService.embedMany` 中 AssetFeed 专用的包装按每次请求最多 64 个输入拆分，因为固定版本的 `@ai-sdk/openai-compatible@2.0.72` 工厂不会把提供商设置中的 `maxEmbeddingsPerCall` 传给模型：请求边界上的测试看到 150 个值被分成三次请求，分别为 64、64 和 22 个 (verification: unit)
- AC5 — 知识库搜索以 `input_type: "query"` 嵌入查询，索引发送 `input_type: "document"` 或省略该字段；其他提供商的嵌入请求不变 (verification: unit)
- AC6 — 使用该重排序模型的知识库搜索会向 `/rerank` 发送 `{model, query, documents, top_n}`，即使向量搜索返回更多结果也最多发送 100 个文档，并按 `relevance_score` 对结果排序 (verification: unit)
- AC7 — 提供商设置和模型选择器中，AssetFeed 的徽标、显示名称及生成的目录消费端保持一致，且提供商和创建者出现在两个目录索引中 (verification: renderer)
- AC8 — 使用测试密钥的真实隔离桌面会话可为一份小文档建立索引并完成启用重排序的搜索，日志和验证证据中不含密钥 (verification: Electron)
- AC9 — 在实施基线上通过受影响的 provider-registry 检查，重新生成的数据与源文件一致 (verification: unit)

## Risks

AI SDK 的 OpenAI 兼容嵌入模型默认每次调用批量处理 2048 个输入，而 AssetFeed API 只接受 64 个；没有 AC4 规定的单次调用上限，大请求会被拒绝。查询模式钩子 (AC5) 会改动共享的 `AiService` 类型，需要评审者同意；没有它，查询将使用文档模式。超过 1024 个 token 的文档会被 API 截断，因此高于该值的分块设置会悄悄丢失文本。上述外部事实可能变化，它们来自 AssetFeed 的公开文档，实施时必须重新核实。AssetFeed API 需要密钥，因此 AC8 需要 AssetFeed 提供测试密钥，无法在 CI 中运行。实施 PR 之前须先获得上游对本 Spec 精确提交的批准；本说明不声明已获批准。
