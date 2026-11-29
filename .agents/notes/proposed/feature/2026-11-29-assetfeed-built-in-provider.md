# Agent Note: AssetFeed built-in embedding and rerank provider

Status: proposed

English | [中文](2026-11-29-assetfeed-built-in-provider.zh.md)

## Problem

AssetFeed serves an embedding model and a reranking model through an OpenAI-compatible API. To use them in a knowledge base today, a user creates a custom provider and types the base URL, both model IDs and the API key by hand. No bundled preset defines which endpoints, model IDs and capabilities Cherry Studio should use for them.

## Proposal

Add a global-edition-only `assetfeed` provider named AssetFeed for knowledge-base embedding and reranking. API keys come from https://assetfeed.com/api-keys and are sent as `Authorization: Bearer <key>`.

- Connection: one `openai-chat-completions` endpoint config with adapter family `openai-compatible` and base URL `https://api.assetfeed.com/api/v1/models`. The path already contains `/v1/`, so `formatApiHost` leaves it unchanged. The existing OpenAI-compatible SDK paths then resolve to `POST /embeddings` and `POST /rerank` under that base URL.
- Models: a new `assetfeed` creator hand-lists `assetfeed-embed-v1` (capability `embedding`) and `assetfeed-rerank-v1` (capability `rerank`). The provider maps them to the request IDs `assetfeed/assetfeed-embed-v1` and `assetfeed/assetfeed-rerank-v1` through `apiModelId`. Declaring the capabilities keeps both models out of chat selectors. The creator uses the vendor-specific `idPrefixes` value `assetfeed`.
- Model list: `modelListSource: 'registry'`. The public list at `https://api.assetfeed.com/api/v1/models/models` also returns an OCR model, which this proposal does not expose, so the registry serves exactly the two models above.
- Embedding contract: the request body is `{model, input, dimensions?, encoding_format?, input_type?}`. The API accepts output sizes 1024, 512 and 256 and at most 64 inputs per request. Cherry Studio sends no `dimensions`; the knowledge-base form stores whatever size the existing one-text probe in `useEmbeddingDimensions` returns. This proposal adds no dimensions control.
- Batch limit: the AI SDK's OpenAI-compatible embedding model splits calls at 2048 inputs. For AssetFeed the per-call limit must be 64 on every embedding path (indexing, query, dimension probe, health check), set as the model's `maxEmbeddingsPerCall` or an equivalent wrapper, not only in the knowledge-base indexing job.
- Query and document mode: `input_type` takes `"query"` or `"document"` and defaults to `"document"`. Today `AiService.embedMany` passes no provider options, and the SDK's OpenAI-compatible embedding model forwards only `dimensions` and `user`, so a knowledge-base search embeds the query in document mode. That works but is not the intended retrieval mode. The smallest hook: add an optional `inputType` to `AiEmbedRequest`, set to `query` by `embedKnowledgeQuery` (indexing keeps the default), and let an AssetFeed-only `fetch` wrapper in the provider settings move it from a per-call header into the JSON body as `input_type`. If reviewers prefer not to add the hook, queries stay in document mode and AC5 is dropped. The SDK behaviour was read from its documented options and must be confirmed against the installed version when implementing.
- Truncation: the published API pages state that over-long input is truncated, not rejected. For embeddings, queries over 512 tokens and documents over 1,024 are truncated (https://assetfeed.com/models/embeddings/api). For reranking, queries over 1,024 tokens and documents over 4,096 are truncated (https://assetfeed.com/models/reranker/api). The same pages state the per-request limits: 1 to 64 texts for embeddings and up to 100 documents for reranking.
- Rerank contract: the request body is `{model, query, documents, top_n}` and the response is `{results: [{index, relevance_score}]}`, which is what `OpenAICompatibleRerankingModel` in `packages/ai-sdk-provider` already sends and parses. The API takes up to 100 documents per request. The knowledge-base search sends at most 100 candidates: it keeps the 100 best vector-search results and passes them to rerank in one request, and results beyond them are not part of the reranked list. Batching is rejected because scores from separate requests are not guaranteed to be comparable.
- Metadata: `website.apiKey` https://assetfeed.com/api-keys, `website.docs` https://assetfeed.com/models/embeddings, `website.models` https://assetfeed.com/models, `website.official` https://assetfeed.com, plus the AssetFeed logo.
- Registration: the provider and creator must be added to the two static catalogue indexes, `packages/provider-registry/src/creators/index.ts` (import and entry, like `voyage`) and `packages/provider-registry/src/providers/index.ts` (import and entry, like `p_voyageai`). The Agent Note directories have no index file to update; the docs index and pairing checks pass with this note as is.
- Out of scope: OCR (`assetfeed/assetfeed-ocr-v1`, `POST /chat/completions` with image parts). Cherry Studio has no slot for a chat-style OCR model: image-to-text runs through the fixed processors in `src/main/features/fileProcessing/processors/registry.ts`. Adding one is a separate Spec. The other AssetFeed services (AI detector, classifier, MCP server) are also out of scope.
- No new runtime, adapter family, endpoint type, storage schema or catalogue-generator change is proposed. File scope, matching AC4 to AC7: `packages/provider-registry/src/creators/assetfeed.ts`, `src/providers/assetfeed.ts` and both index files `src/creators/index.ts` and `src/providers/index.ts` (AC1, AC7); `src/main/ai/AiService.ts` (the optional `inputType` on `AiEmbedRequest` and the embedding path where the 64-input cap applies, AC4 and AC5); `src/main/ai/provider/config.ts` (the AssetFeed provider settings with the `fetch` wrapper that writes `input_type`, and the per-call cap, AC4 and AC5); `src/main/features/knowledge/pipeline/indexing/embed.ts` (`embedKnowledgeQuery` sets `query`, AC5); `src/main/features/knowledge/pipeline/indexing/rerank.ts` (the 100-candidate cap, AC6); the AssetFeed logo in the renderer's existing provider icon location (AC7); and tests beside each changed file. `data/*.json` is regenerated, not hand-edited.

Sources: [embeddings](https://assetfeed.com/models/embeddings), [reranker](https://assetfeed.com/models/reranker). Recheck these externally owned facts when implementing.

## Alternatives considered

A custom OpenAI-compatible provider already works but is not discoverable and needs manual model IDs. Exposing the OCR model as a chat model would list it in chat selectors without image-to-text semantics. Serving the model list from the API would add the same OCR model. A dedicated adapter family is not needed because AssetFeed's endpoints already match the OpenAI-compatible embedding and rerank formats. Voyage-style `defineProvider` with a custom `adapterFamily` was rejected for the same reason.

## Acceptance criteria

- AC1 — The global edition lists AssetFeed with base URL `https://api.assetfeed.com/api/v1/models`, the API-key, docs and model links above, and exactly the two models; other editions and providers are unchanged (verification: unit)
- AC2 — `assetfeed/assetfeed-embed-v1` resolves with the `embedding` capability and `assetfeed/assetfeed-rerank-v1` with `rerank`, both with the exact request IDs and without chat capabilities (verification: unit)
- AC3 — A knowledge base created with the embedding model records its probed dimensions (verification: unit)
- AC4 — Every embedding path for AssetFeed (indexing, query, dimension probe, health check) is split into requests of at most 64 inputs: 150 values produce three requests of 64, 64 and 22 (verification: unit)
- AC5 — A knowledge-base search embeds the query with `input_type: "query"` and indexing sends `input_type: "document"` or omits it; other providers' embedding requests are unchanged (verification: unit)
- AC6 — A knowledge-base search with the rerank model sends `{model, query, documents, top_n}` to `/rerank`, sends at most 100 documents even when the vector search returned more, and orders results by `relevance_score` (verification: unit)
- AC7 — The AssetFeed logo, display name and generated catalogue consumers are consistent in the provider settings and model selectors, and the provider and creator appear in both catalogue indexes (verification: renderer)
- AC8 — A real isolated desktop session with a test key indexes a small document and answers a rerank-enabled search, with no key in logs or evidence (verification: Electron)
- AC9 — Affected provider-registry checks pass on the implementation base and regenerated data matches the source (verification: unit)

## Risks

The AI SDK's OpenAI-compatible embedding model batches by a default of 2048 inputs per call, while the AssetFeed API accepts 64; without the per-call limit of AC4 a large request is rejected. The query-mode hook (AC5) touches shared `AiService` types and needs reviewer agreement, and without it queries run in document mode. Documents longer than 1024 tokens are truncated by the API, so chunk settings above that lose text silently. The external facts above can change; they come from AssetFeed's public docs and the implementation must recheck them. The AssetFeed API requires a key, so AC8 needs a test key supplied by AssetFeed and cannot run in CI. Upstream approval of this exact Spec precedes the implementation PR; this note claims none.
