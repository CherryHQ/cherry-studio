# Agent Note: Editing a queued follow-up turns it back into a composer draft

Status: proposed

English | [中文](2026-12-28-queued-follow-up-edit-as-draft.zh.md)

## Problem

A user who clicks Edit on a queued follow-up expects that message to stay unsent until they submit it again. The current design cannot guarantee that.

Edit keeps the item in the main-owned queue under a window-owned edit lock (`editors` in `src/main/ai/ComposerFollowupQueueService.ts`) and copies its content into the composer. The renderer mirrors the lock in volatile refs (`src/renderer/components/composer/useFollowupQueue.ts`). One message therefore exists twice during an edit, and the two copies have different lifetimes. Whenever the lock ends while the composer copy survives, both are sent:

- **Tab hidden.** Tabs are kept alive with React `<Activity>` (`src/renderer/components/layout/KeepAliveActivity.tsx`). Hiding a tab runs the hook's cleanup (`useFollowupQueue.ts:302`), which calls `ai.followups.release_edit`. Main drains the original as soon as the turn is done, while the hidden composer keeps the edited text. Submitting it after returning sends a second message.
- **Conversation switch in Chat.** `applyDraftScopeSwitch` in `ChatComposer.tsx` first persists the edited text as the conversation's ordinary draft and then releases the lock. The same duplicate follows on return.
- **Agent composer.** `queuedEditOwnership` in `AgentComposer.tsx` restores the ordinary draft when the lock ends, so nothing is duplicated, but the edit is lost and the unedited original is sent.

Two older defects come from the same structure. The first Edit in Chat overwrites an unsent composer draft, a gap #21863 left open. An item whose dispatch is already in flight can be both sent and loaded into the composer, because the message-edit branch of `editItem` restores the item before `ai.followups.remove` settles.

## Proposal

### Behavior

Edit removes the item from the queue and makes its content the conversation's ordinary composer draft.

1. The renderer calls the existing `ai.followups.remove` and waits for the result. Main removes the item atomically and refuses an item that is being dispatched or is already gone. Until the result arrives, another Edit in the same conversation is ignored.
2. Only after a successful removal does the renderer load the item's text, tokens, attachments, and captured model, knowledge and reasoning selections into the composer. A refused removal changes nothing.
3. From then on the content is an ordinary draft. Tab hiding, conversation switches, input-history preview and sent-message editing treat it under their existing draft rules. Only an explicit submit sends it: a busy conversation enqueues one new item at the tail, an idle conversation sends directly.
4. Edit is refused when the composer holds non-whitespace text, tokens or attachments. A knowledge base selection alone does not count as input. The composer and the queue stay unchanged and a localized notice asks the user to send or clear the current input first.
5. A composer that is editing a sent message keeps its current rule: Edit removes the item and replaces the editor content. Only the ordering changes, to the one in steps 1 and 2.
6. If the composer has left the conversation before main confirms the removal, the content becomes that conversation's draft. A composer without draft persistence re-enqueues it instead, so the content is never lost. Draft storage has no reasoning or service-tier fields, so those captured selections are not carried on this path.

### Removed

| Layer | Removed |
|---|---|
| Main service | `editors`, `beginEdit`, `releaseEdit`, the `consumeEditId` input of `enqueue`, the window-destroyed and released-to-pool restore, and the `editing` flag in published snapshots |
| IPC | `ai.followups.begin_edit`, `ai.followups.release_edit`, the `consumeEditId` parameter |
| Shared types | `ComposerFollowupQueueItem.editing` |
| Renderer hook | `FollowupEditLease`, `releaseEdit`, `consumeEdit`, `retainEdit`, `getActiveEditLease`, `settleRetainedEdit`, and the lock cleanup effects |
| Composers | The release, consume and retain call sites in `ChatComposer.tsx`, and `queuedEditOwnership` in `AgentComposer.tsx` |
| Dock | The Editing badge and the disabled steer action on composer queue items. Both stay for Pi Durable native follow-ups, which share the dock |

### Unchanged

The queue stays main-owned and memory-only. Cross-window snapshots, compare-and-swap reorder, pause, steer and draining without a window keep their contracts from #25862. Pi Durable native follow-up editing, owned by [the Pi Durable queue note](../../implemented/feature/2026-11-26-pi-durable-queue.md), is not touched. A resubmitted message captures its chat target at submission, like every queued payload under [the Cherry Cloud ownership note](../../implemented/architecture/2026-11-08-cherry-cloud-ownership-convergence.md).

## Alternatives considered

- **Keep the lock and hold it while a tab is hidden.** Rejected: it repairs one path. The conversation-switch duplicate remains, and every future lifecycle path can separate the lock from the copy again.
- **Keep the lock under one hook-owned edit session that stashes the ordinary draft.** Rejected: leaving a conversation must end the session, and ending it sends the original. A lock that never ends implicitly needs sessions that outlive the composer, recovery for orphaned locks and a rule for closed windows.
- **Write the composer content back into the clicked item's slot when the composer is not empty (#21863).** Rejected: content the user never submitted enters the auto-send queue.
- **Stash the ordinary draft and restore it after the edit.** Rejected: the stash is hidden state with its own lifetime, the same shape as the defect being removed.
- **A per-item hold flag that keeps the item queued but never auto-sent.** Not chosen: it survives a closed window but adds queue state and a release control. Revisit it if losing an edited draft on window close proves costly.
- **Inline editing in the queue row.** Rejected: each row would need a second editor for tokens, attachments and model controls.

Codex, Gemini CLI and Zed's move-to-composer action remove the item on edit. Gemini CLI allows it only when the input is empty.

## Acceptance criteria

- AC1 — Clicking Edit on a queued follow-up removes it from the queue in every window and loads its text, tokens, attachments and captured selections into the composer; the dock shows no editing marker. (verification: main unit + renderer)
- AC2 — After Edit, hiding and re-showing the tab, or switching to another conversation and back, dispatches nothing, and the content is still in that conversation's composer on return. (verification: renderer + Electron)
- AC3 — Submitting the edited content enqueues exactly one item at the tail while a turn runs and sends exactly one message while idle; the original text is never dispatched. (verification: renderer + Electron)
- AC4 — Edit on an item that main is already dispatching, or that another window removed first, leaves both the composer and the queue unchanged. (verification: main unit + renderer)
- AC5 — Edit while the composer holds non-whitespace text, tokens other than a knowledge base selection, or attachments changes neither the composer nor the queue and shows a notice translated in every shipped locale. (verification: renderer + i18n check)
- AC6 — When the composer has left the conversation before main confirms the removal, the content appears as that conversation's draft and not in the conversation now shown. (verification: renderer)
- AC7 — Closing a window never dispatches a message that was taken out for editing, and items still queued drain without a window. (verification: main unit)
- AC8 — `ai.followups.begin_edit`, `ai.followups.release_edit`, the `consumeEditId` parameter and the composer queue item's `editing` flag no longer exist in the IPC schema, the main service or the renderer hook. (verification: typecheck + source search)
- AC9 — Pi Durable native follow-up editing behaves as before. (verification: existing `NativeQueuedFollowups` and `followups` tests)

## Risks

- **Edit-target switching changes.** #21863 let a user click Edit on B while editing A and returned A′ to its slot. That now needs a submit first. A refused Edit discards nothing, which was the complaint in #21855.
- **Window close loses the edited draft.** A message taken out for editing is a memory-only draft. Closing the window or quitting drops it, where the lock returned it to the queue and sent it unedited.
- **Other windows lose the marker.** They see the item disappear instead of an Editing badge.
- **Agent deliveries stop waiting.** A cross-Session delivery yields only to runnable queued items, so it no longer waits for a message that is being edited.
- **Tests are replaced.** Lock tests in the hook, both composers and the main service are deleted for removal tests. The smoke spec `tests/e2e/smoke/queuedFollowupEditing.test.ts` asserts the #21863 write-back and must be rewritten.
- **Draft-cache overlap.** Open PRs #30358 and #25550 change composer draft storage and can conflict with the composer layer.
