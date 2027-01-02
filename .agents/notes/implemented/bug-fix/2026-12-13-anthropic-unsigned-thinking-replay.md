# Agent Note: Drop unsigned Anthropic thinking before replay

Status: implemented

English | [中文](2026-12-13-anthropic-unsigned-thinking-replay.zh.md)

## Problem

Claude streams a thinking block's text first and its `signature_delta` last. When the user stops a reply before the signature arrives, the persisted assistant message keeps a reasoning part with text but no `anthropic` provider metadata. If the reply had no other content yet, that reasoning part is all the message holds.

On the next turn, [messageRules.ts](../../../../src/main/ai/messages/messageRules.ts) `toModelMessages` kept the part, because it only drops blank reasoning. `@ai-sdk/anthropic` then drops reasoning that has neither a `signature` nor `redactedData` field, so the request carried an assistant message with `content: []`. Anthropic rejects empty content in any message except an optional final assistant turn. Every later turn in that topic sent the same history and failed, until the user deleted or regenerated the stopped reply.

## Decision

On the Anthropic Messages route (`preserveEmptyAnthropicThinking`), `toModelMessages` drops a reasoning part when the SDK would drop it: no `signature` field and no `redactedData`. A turn left with no parts is then removed, and the user turns around it are merged. Empty assistant text is already handled this way.

The renderer replaces the provider metadata of edited reasoning with a `cherry.editedReasoningReplay: 'think'` marker. Keep that reasoning so it can be replayed as `<think>` text.

Keep route-bound reasoning when continuing a tool call in the active turn. The selected model may be Anthropic even when a fallback issued the call. The [retry wrapper](../../../../src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts) needs the binding to send the result back to that fallback or stop before dispatch if the route is unavailable.

## Alternatives considered

- Replacing the empty turn with `...` text after conversion, as `ensureNonEmptyAssistantContent` does for Gemini: the check would have to predict which reasoning parts the Anthropic SDK drops after conversion. It would also send the model a fake reply, where the existing blank-text rule removes the turn.
- Dropping unsigned reasoning when the stream is persisted: the user would lose the partial thought shown in the UI, and other providers can replay unsigned reasoning.

## Consequences

The check mirrors the SDK's own (`signature != null`, `redactedData != null`), so only reasoning the SDK already discarded is affected. Non-empty thinking with an empty-string signature is still sent, as before.

Removing the drop brings back the stuck topic. Removing the edited-reasoning exception silently drops the user's corrected thought on Claude.

## Verification

- Regression — `src/main/ai/messages/__tests__/messageRules.anthropicSerialization.test.ts` replays a reasoning-only turn without a signature over a loopback Anthropic endpoint and expects a single merged user message on the wire. On the pre-fix code the wire carries `{ "role": "assistant", "content": [] }`.
- Regression — the same file replays edited reasoning, which has the marker and no signature, and expects it as `<think>` text. With the marker check removed, this test fails.
- Regression — the streaming tests check the next answer delivered by `Agent.stream`. After tool approval, only the original fallback receives the encrypted reasoning and tool result. If that fallback is unavailable, the caller gets `ToolContinuationRouteError` and no request is sent.
