# Agent Note: Omit reasoning history for custom Groq Chat Completions providers

Status: implemented

English | [中文](2026-12-01-groq-compatible-reasoning-history.zh.md)

## Problem

In #22498, Groq rejected an assistant history message containing `reasoning_content: ""`. The patched OpenAI-compatible SDK emits the field on every assistant message. A custom configuration targeting Groq uses that SDK, while the built-in Groq preset uses its dedicated adapter.

## Decision

On the generic Chat Completions adapter, a request body transform removes `reasoning_content` from assistant messages when the configured origin is `https://api.groq.com`. It keeps the rest of the request, including assistant text and tool calls.

## Alternatives considered

- Change the shared SDK patch. Other providers rely on `reasoning_content` being present, including when its value is empty.
- Remove reasoning parts before serialization. The SDK still emits an empty `reasoning_content` field.

## Consequences

Custom providers configured against Groq's official origin can replay assistant turns without this rejected field. Relay hosts and other adapters retain their own serialization behavior.

## Verification

- Regression — `pnpm exec vitest run --project main src/main/ai/provider/__tests__/config.test.ts` captures the actual SDK JSON and verifies that direct Groq requests preserve assistant text and omit both empty and populated `reasoning_content`. A lookalike host retains both values. The test uses a local fetch stub.
