# Agent Note: Keep reply text and transient status in their original timeline segments

Status: proposed

English | [中文](2026-12-22-agent-reply-source-order.zh.md)

## Problem

A streamed source can omit a blank part that later appears in the final snapshot. Matching text by array index can then move an opening paragraph below the answer. Reusing an earlier retry status ID after new user input can place that status above the input. These are ordering issues, distinct from [part ID uniqueness](../../implemented/bug-fix/2026-12-02-agent-session-part-ownership.md).

## Proposal

Within the [reply ledger](../../../../src/main/ai/agentSession/ReplyLedger.ts), reconcile text and reasoning against the same source and stable evidence before allocating new slots. After filtering padding, derive parts, IDs and positions from one ordered sequence. Never move a tool or cross an input, independent source or compaction boundary. Apply the same constraints to [recovery and history](../../../../src/main/data/services/AgentSessionMessageService.ts). Correct historical presentation only when the evidence is unambiguous; do not migrate stored rows.

Keep one transient identity within a status burst. A new burst after a placed text or image input needs a new segment identity. Late or duplicate settlement cannot close a newer burst. Draft text must never become durable history.

## Alternatives considered

- Sort the whole reply by text or arrival time. Either can reorder tools or repeated paragraphs.
- Always append transient data at render time. That cannot repair an ID already attached to an earlier segment.

## Acceptance criteria

- AC1 — In a 24-step synthetic reply with 48 tool calls, adding leading blank parts during settlement preserves opening → answer order and equal lengths for parts, IDs and positions after save and reopen. (verification: integration, owner: reply ledger)
- AC2 — Recovery preserves tool order and input boundaries. Ambiguous, imported or incomplete history stays unchanged. Repeated reconciliation is idempotent. (verification: integration, owner: session messages)
- AC3 — After text or image input a fresh status appears after that input. Duplicate settlement does not remove a later status or persist a draft. (verification: renderer, owner: message projection)

## Risks

Repeated text is not a reliable identity. Preserve existing positions when source or boundary information is insufficient.
