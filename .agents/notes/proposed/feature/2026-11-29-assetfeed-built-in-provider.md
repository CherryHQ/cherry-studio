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
- Embedding contract: the request body is `{model, input, dimensions?, encoding_format?, input_type?}`. The API accepts output sizes 1024, 512 and 256, at most 64 inputs per request, and truncates queries at 512 tokens and documents at 1024 tokens. Cherry Studio sends no `dimensions`; the knowledge-base form stores whatever size the existing one-text probe in `useEmbeddingDimensions` returns. This proposal adds no dimensions control.
- Rerank contract: the request body is `{model, query, documents, top_n}` and the response is `{results: [{index, relevance_score}]}`, which is what `OpenAICompatibleRerankingModel` in `packages/ai-sdk-provider` already sends and parses. The API takes up to 100 documents and truncates each at 4096 tokens.
- Metadata: `website.apiKey` https://assetfeed.com/api-keys, `website.docs` https://assetfeed.com/models/embeddings, `website.models` https://assetfeed.com/models, `website.official` https://assetfeed.com, plus the AssetFeed logo.
- Out of scope: OCR (`assetfeed/assetfeed-ocr-v1`, `POST /chat/completions` with image parts). Cherry Studio has no slot for a chat-style OCR model: image-to-text runs through the fixed processors in `src/main/features/fileProcessing/processors/registry.ts`. Adding one is a separate Spec. The other AssetFeed services (AI detector, classifier, MCP server) are also out of scope.
- No new runtime, adapter family, endpoint type, storage schema or catalogue-generator change is proposed. Implementation touches only the registry sources `packages/provider-registry/src/creators/assetfeed.ts` and `src/providers/assetfeed.ts` plus the logo; `data/*.json` is regenerated, not hand-edited.

Sources: [embeddings](https://assetfeed.com/models/embeddings), [reranker](https://assetfeed.com/models/reranker). Recheck these externally owned facts when implementing.

## Alternatives considered

A custom OpenAI-compatible provider already works but is not discoverable and needs manual model IDs. Exposing the OCR model as a chat model would list it in chat selectors without image-to-text semantics. Serving the model list from the API would add the same OCR model. A dedicated adapter family is not needed because AssetFeed's endpoints already match the OpenAI-compatible embedding and rerank formats. Voyage-style `defineProvider` with a custom `adapterFamily` was rejected for the same reason.

## Acceptance criteria

- AC1 — The global edition lists AssetFeed with base URL `https://api.assetfeed.com/api/v1/models`, the API-key, docs and model links above, and exactly the two models; other editions and providers are unchanged (verification: unit)
- AC2 — `assetfeed/assetfeed-embed-v1` resolves with the `embedding` capability and `assetfeed/assetfeed-rerank-v1` with `rerank`, both with the exact request IDs and without chat capabilities (verification: unit)
- AC3 — A knowledge base created with the embedding model records its probed dimensions, and indexing sends no more than 64 inputs per embedding request, including callers other than the 10-chunk indexing batch (verification: unit)
- AC4 — A knowledge-base search with the rerank model sends `{model, query, documents, top_n}` to `/rerank` and orders results by `relevance_score` (verification: unit)
- AC5 — The AssetFeed logo, display name and generated catalogue consumers are consistent in the provider settings and model selectors (verification: renderer)
- AC6 — A real isolated desktop session with a test key indexes a small document and answers a rerank-enabled search, with no key in logs or evidence (verification: Electron)
- AC7 — Affected provider-registry checks pass on the implementation base and regenerated data matches the source (verification: unit)

## Risks

The AI SDK's OpenAI-compatible embedding model batches by a default of 2048 inputs per call, while the AssetFeed API accepts 64. The indexing job sends 10 chunks per call, but the implementation must cap other callers or set the per-call limit for this provider; otherwise a large request is rejected. Documents longer than 1024 tokens are truncated by the API, so chunk settings above that lose text silently. The external facts above can change; they come from AssetFeed's public docs and the implementation must recheck them. The AssetFeed API requires a key, so AC6 needs a test key supplied by AssetFeed and cannot run in CI. Upstream approval of this exact Spec precedes the implementation PR; this note claims none.
