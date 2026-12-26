# Agent Note: Restore response-based context usage in Chat

Status: implemented

English | [中文](2026-12-01-chat-context-usage-rollback.zh.md)

## Problem

The [request-based estimate](2026-11-28-chat-context-request-footprint.md) applied `tokenx` to every persistent chat. [Issue #26071](https://github.com/CherryHQ/cherry-studio/issues/26071) reported a large increase after upgrading. On synthetic text, `tokenx` also counted substantially more tokens than the DeepSeek V4.1 Flash tokenizer for Chinese prose and JSON tool output.

## Decision

Restore the desktop behavior before #25634. The Chat meter reads the active assistant reply's saved context count. Turn-start compaction again uses the latest available count as its starting point, while in-loop and sliding-window compaction return to their previous policies. Preserve the published `ai-core` option for external callers.

## Alternatives considered

A model-specific tokenizer could keep the request-based design. It would need validation against actual requests for each supported model and endpoint before replacing the default counter again.

## Consequences

Conversations whose active reply lacks a saved context count show no meter until a reply supplies one. A provider that aggregates usage across server-side tool steps can again inflate the displayed count and trigger early compaction.

## Verification

- Regression — Electron with a loopback provider verifies that the meter follows the saved step usage after a new reply, and that reopening history without a saved count leaves the meter hidden.
