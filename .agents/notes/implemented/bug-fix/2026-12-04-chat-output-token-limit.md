# Agent Note: Preserve replies that reach the output token limit

Status: implemented

English | [中文](2026-12-04-chat-output-token-limit.zh.md)

## Problem

When the SDK ends a chat stream with `finishReason: length`, the partial reply reaches persistence through the success handler. The saved message then appears complete. [Issue #26400](https://github.com/CherryHQ/cherry-studio/issues/26400) reports this outcome.

## Decision

Retain the SDK finish reason while draining the chunk stream. Classify `length` as an output-token-limit error for Cherry-managed conversations after cancellation and other stream failures have been handled. The existing error handler persists the accumulated content and adds the localized diagnostic.

## Alternatives considered

Converting the SDK finish chunk to a generic error would also change caller-owned gateway responses. Those requests use the original finish reason in the wire protocol.

## Consequences

Chat history retains the partial assistant reply and its error state. Caller-owned streams keep their original finish reason and normal protocol completion.

## Verification

- Regression — The chat turn integration test sends identical truncated content through the chat and caller-owned prompt entry points. A test persistence backend receives the partial reply in both cases and exactly one output-limit error part for chat.
- Protocol fidelity checks cover provider adapters, and stream manager and persistence tests cover existing terminal paths.
