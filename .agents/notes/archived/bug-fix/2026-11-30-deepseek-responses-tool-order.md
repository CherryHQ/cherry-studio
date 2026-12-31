# Agent Note: Keep DeepSeek Responses tool calls with their results

Status: implemented

English | [中文](2026-11-30-deepseek-responses-tool-order.zh.md)

## Problem

The AI SDK emits same-step assistant text and function calls as separate Responses items, then appends the client tool results. If a function call precedes assistant text in the step, DeepSeek can return HTTP 400 even though the matching result appears later in the request. DeepSeek requires the call group to receive all its results before the next message item. [Issue #18741](https://github.com/CherryHQ/cherry-studio/issues/18741) · [DeepSeek tool call ordering](https://api-docs.deepseek.com/guides/tool_calls/#inserting-tool-calls-mid-conversation)

## Decision

After context preparation, the DeepSeek Responses middleware moves ordinary synchronous client calls with matching results past the last text part in the same assistant message. Call order and result order are each preserved. The rule applies to recognizable DeepSeek models on Responses routes and works for both live tool steps and saved history.

## Alternatives considered

Splitting the shared history into additional steps would place same-step narration after tool results and could split parallel calls. Rewriting the stored transcript would also change replay on routes that accept the original item order.

## Consequences

DeepSeek receives narration before the contiguous call and result group. Stored history and the common conversion retain their original ordering. Calls without matching results, provider tools, and asynchronous calls keep their own handling.

## Verification

- Regression — `deepseekResponsesToolOrder.test.ts`: verifies request item order and matched parallel results during the live tool loop and history replay, with OpenAI as a control.
- API — DeepSeek V4 Pro returned HTTP 400 for the original ordering and completed with HTTP 200 for the reordered version of the same synthetic history.
- Electron — DeepSeek V4 Pro completed a follow-up through the official Responses endpoint using a saved synthetic conversation with 13 prior turns.
