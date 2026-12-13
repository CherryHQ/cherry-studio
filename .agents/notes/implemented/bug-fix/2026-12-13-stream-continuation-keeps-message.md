# Agent Note: Keep the resumed message when a continuation ends before its first chunk

Status: implemented

English | [中文](2026-12-13-stream-continuation-keeps-message.zh.md)

## Problem

After the user answers a tool approval, `prepareContinueDispatch` in [PersistentChatContextProvider.ts](../../../../src/main/ai/streamManager/context/PersistentChatContextProvider.ts) applies the decisions to the stored assistant message, sets it to `pending`, and starts a continuation. That continuation's `PersistenceListener` writes its terminal message over the same row (`assistantMessageId: anchor.id`). `MessageServiceBackend` writes a paused or error terminal even when there is no message (`canPersistEmptyTerminal`), so the row always leaves `pending`.

[AiStreamManager.ts](../../../../src/main/ai/streamManager/AiStreamManager.ts) sets `exec.finalMessage` only when the first chunk arrives. If the user stopped the continuation before that, the paused result carried no message and the backend wrote `parts: []`. If the provider call failed first, for example on a network error or an invalid key, `ensureTerminalFinalMessage` built an empty message and the error part was appended to it. Either way the row lost the text, reasoning and tool calls produced before the approval. Only an error block was left, or nothing.

## Decision

At launch, `AiStreamManager` keeps the request's last message as `exec.resumedMessage` when that message is the anchor itself: an assistant message with the anchor's id and at least one part. Until a chunk arrives, it is the terminal message. The paused result falls back to it, and `ensureTerminalFinalMessage` uses it before building an empty message. After the first chunk, `exec.finalMessage` is the accumulator's message, which is already seeded from the same resumed message.

The parts check excludes agent-session turns, whose request ends with an empty placeholder.

## Alternatives considered

- Skip the terminal write when a continuation ends without a message: the row would stay `pending`, and the error path would still need the existing parts to append its error to.
- Set `exec.finalMessage` to the resumed message at launch: code that reads `exec.finalMessage` as the stream's output would see it before any chunk exists. For example, the turn span would report the resumed message as the continuation's output.

## Consequences

A continuation stopped or failed before its first chunk keeps the message's earlier parts and gets paused or error status. A failure also appends its error part. As in any interrupted run, tool calls that had not finished are marked interrupted. Runs that produced a chunk are unchanged.

Removing the paused fallback brings back the wipe on stop. Removing the `ensureTerminalFinalMessage` fallback brings it back on start failures.

## Verification

- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts` stops a continuation before its first chunk and expects the paused result to carry the resumed parts. On the pre-fix code the paused `finalMessage` is `undefined`.
- Regression — the same file makes `streamText` reject before the stream starts and expects the error result to carry the resumed parts. On the pre-fix code its parts are `[]`.
