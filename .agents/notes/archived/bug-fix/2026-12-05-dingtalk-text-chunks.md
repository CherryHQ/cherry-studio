# Agent Note: Keep DingTalk plain-text reply segments readable

Status: implemented

English | [中文](2026-12-05-dingtalk-text-chunks.zh.md)

## Problem

The DingTalk text fallback cuts at a raw byte boundary, which can split a price or word. A recipient who sees segments out of order has no position indicator.

## Decision

Prefer paragraph breaks, line breaks, and spaces within the UTF-8 byte budget. Number each segment of a split reply and include the label in the 1,800-byte limit. Send one segment at a time through the existing reply or proactive API.

## Alternatives considered

- Cut at the available byte boundary on every segment. This packs more text into each message and can split words and numbers.
- Wait for the client to display each segment before sending the next one. The text-send API provides request results, and the adapter has no recipient-display acknowledgement.

## Consequences

Recipients can order the pieces of a reply by their labels. Removing the labels recovers the original text in send order. The text payload and transport keep their existing rendering and delivery semantics.

## Verification

- Regression — `DingTalkAdapter.test.ts` verifies numbered webhook replies across a paragraph boundary and UTF-8 content through proactive delivery within the text limit.
