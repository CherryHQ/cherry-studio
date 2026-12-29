# Agent Note: Preserve queued Chat continuation paths

Status: implemented

English | [中文](2026-11-19-queued-chat-continuation.zh.md)

## Problem

Follow-ups queued during the same reply captured the same parent. Later sends forked at that parent, hiding earlier queued turns and omitting them from model history. The selected reply can also be deleted while the queue is paused.

## Decision

Main owns Chat queues and advances only items sharing the accepted item's captured active-path anchor, including items held for editing. The accepted reservation identifies the last selected assistant placeholder, or the reply ID reserved for an accepted Steer. A later queued item waits until the promised Steer reply is reserved. Explicitly reserved branches retain their own targets.

The original question is captured with the queued draft. If the explicit reply no longer exists, idle and live admission can use the surviving nonempty user question in the same topic, within the message write transaction. If both anchors are unavailable, retain the draft for the existing failure handling. Edits use Main's current target rather than a stale renderer payload.

## Alternatives considered

- Reading the current active node would let later branch selection redirect an already queued draft.
- Choosing a different model's reply after deletion would silently change selected context. The surviving question is shared by replies.

## Consequences

Sequential follow-ups preserve earlier context without changing unrelated branches. A deleted reply does not redirect queued messages to a sibling reply. Agent sessions and ordinary non-queued Chat submissions retain their existing contracts.

## Verification

- Regression — `ComposerFollowupQueueService.test.ts` exercises consecutive queued replies, distinct targets, concurrent editing and pending Steer reply admission.
- Regression — `PersistentChatContextProvider.test.ts` exercises real SQLite parent links and model history, including branch switches, deletion and failure when both anchors are missing.
- Regression — `AiStreamManager.test.ts`, `dispatch.test.ts` and `useChatRuntimeState.test.tsx` cover the reserved Steer reply identity and original question capture.
