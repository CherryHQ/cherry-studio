# Agent Note: DingTalk text reply ordering

Status: implemented

English | [中文](2026-12-05-dingtalk-reply-order.zh.md)

## Problem

DingTalk text replies can span several HTTP requests. Each reply sends its own parts in sequence, but two replies to the same chat can overlap while one of those requests is pending. The adapter can submit the second reply between two parts of the first.

## Decision

Queue complete text replies by chat ID using the existing keyed sequencer. Keep the original reply context and connection lifetime with each queued reply. Retiring a connection aborts its queued work and starts a fresh queue for the next connection.

## Alternatives considered

Sequencing individual requests would still let replies interleave. A single queue for the adapter would also make an unrelated chat wait for a slow request.

## Consequences

A slow text reply delays subsequent text replies in the same chat. Other chats can still send concurrently. If sending a part fails, the remaining parts of that reply are abandoned and the next reply can proceed. The sequence describes outbound requests. The recipient client controls display order.

## Verification

- Regression — `pnpm test:main src/main/ai/channels/adapters/__tests__/DingTalkAdapter.test.ts`: delays a webhook response to verify whole-reply order and independent chats, then checks queue recovery after a rejected part and cancellation on reconnect.
