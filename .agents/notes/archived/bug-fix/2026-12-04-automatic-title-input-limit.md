# Agent Note: Bound automatic title input

Status: implemented

English | [中文](2026-12-04-automatic-title-input-limit.zh.md)

## Problem

Automatic naming for Chat and Work sends the full first exchange to generate a short title. Long pastes or replies can make that request large. See [#26400](https://github.com/CherryHQ/cherry-studio/issues/26400).

## Decision

Limit each message body to 2,000 UTF-16 code units when serializing the automatic title request, using the same budget as note naming. Keep complete surrogate pairs, message roles, and attachment names.

## Alternatives considered

A token budget would depend on the naming model and tokenizer. A shared budget for the whole exchange could let a long first message consume all the available space.

## Consequences

The title model sees the beginning of each message. Conversation contents and saved attachment data stay intact.

## Verification

- Regression — `TopicNamingService.test.ts` captures the automatic Chat and Work title requests and checks the input cap, emoji boundary, and Chat attachment names.
