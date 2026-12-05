# Agent Note: Resolve embedding requests by model capability

Status: implemented

English | [中文](2026-12-05-embedding-operation-routing.zh.md)

## Problem

A knowledge base stores its own embedding model ID. Older models with the embedding capability but without endpoint metadata could inherit the standalone Responses adapter, which has no embedding factory. Selecting the explicit embeddings endpoint on New API could also lose the adapter that adds the gateway's API version prefix.

## Decision

Embedding requests accept either the model capability or an explicit embeddings endpoint. A declared or configured embeddings endpoint selects its adapter and URL. New API maps it to the existing New API adapter and uses the configured shared host unless a dedicated URL is present.

Legacy models retain provider-native embedding transports. An embedding-capable model that resolves to the standalone Responses adapter uses the OpenAI-compatible embeddings route on the same base URL. The knowledge and chat selectors recognize both operations when a model declares an embeddings endpoint after its primary chat endpoint.

## Alternatives considered

- Reorder model endpoints globally. This would change chat requests on dual-purpose models.
- Rewrite stored model rows. Runtime resolution already has the capability and endpoint metadata for existing rows, and provider presets apply at read time.

## Consequences

A selected model with no declared embedding capability fails before an HTTP request. An SDK without an embedding model or an upstream HTTP 404 produces a message with the selected model and provider. The original SDK error is retained as the cause.

## Verification

- Regression — `AiService.test.ts`: exercises the real SDK against intercepted HTTP for dedicated and shared URLs, legacy model metadata, and the New API preset on a bare host. Checks error context for HTTP 404 and zero HTTP requests for a chat-only model.
- Regression — `endpoint.test.ts` and `model.test.ts`: cover native routes with legacy metadata and dual-purpose model selection.
