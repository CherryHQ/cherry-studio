# Agent Note: Editing a queued follow-up turns it back into a composer draft

Status: proposed

English | [中文](2026-12-28-queued-follow-up-edit-as-draft.zh.md)

## Problem

A user who clicks Edit on a queued follow-up expects that message to stay unsent until they submit it again. The current design cannot guarantee that.

Edit keeps the item in the main-owned queue under a window-owned edit lock (`editors` in `src/main/ai/ComposerFollowupQueueService.ts`) and shows its content in the composer as a temporary draft over the conversation's ordinary draft (`queuedEdit` in `src/renderer/components/composer/variants/shared/useTemporaryDraft.ts`). The renderer mirrors the lock in volatile refs (`src/renderer/components/composer/useFollowupQueue.ts`). One message therefore exists twice during an edit, and the two copies have different lifetimes. The lock ends whenever the hook's effects are cleaned up, and the temporary draft does not outlive it:

- **Tab hidden.** Tabs are kept alive with React `<Activity>` (`src/renderer/components/layout/KeepAliveActivity.tsx`). Hiding a tab runs the hook's cleanup, which calls `ai.followups.release_edit`. Main dispatches the unedited original as soon as the turn is done. On return the composer drops the temporary draft and shows the ordinary draft again.
- **Conversation switch.** Switching conversations runs the same cleanup in both composers, with the same result.

In both cases the edit is lost and the message the user chose to edit is sent anyway. Before #30358 the Chat composer kept the edited text as the conversation's draft instead, so the same paths sent the message twice.

One older defect comes from the same structure. An item whose dispatch is already in flight can be both sent and loaded into the composer, because the message-edit branch of `editItem` restores the item before `ai.followups.remove` settles.

## Proposal

### Behavior

Edit removes the item from the queue and makes its content the conversation's ordinary composer draft.

1. The renderer calls the existing `ai.followups.remove` with a `forEdit` marker and waits for the result. Main removes the item atomically and refuses an item that is being dispatched or is already gone. Until the result arrives, another Edit in the same conversation is ignored.
2. Only after a successful removal does the renderer load the item's text, tokens, attachments, and captured model, knowledge and reasoning selections into the composer. A refused removal changes nothing.
3. From then on the content is an ordinary draft. Tab hiding, conversation switches, input-history preview and sent-message editing treat it under their existing draft rules. Only an explicit submit sends it: a busy conversation enqueues one new item at the tail, an idle conversation sends directly. Repeating the submit while the first one is still being accepted does not queue a second copy.
4. Edit is refused when the composer holds non-whitespace text, tokens or attachments. A knowledge base selection alone does not count as input. The composer and the queue stay unchanged and a localized notice asks the user to send or clear the current input first. The same check runs again when main confirms the removal. If input arrived in between, the composer keeps it, the message returns to the tail of the queue as a new item, and the notice is shown.
5. A composer that is editing a sent message is exempt from step 4 and keeps its current rule: Edit removes the item and replaces the editor content. Only the ordering changes, to the one in steps 1 and 2.
6. If the composer has left the conversation before main confirms the removal, the content becomes that conversation's draft. When that conversation already holds a saved draft, or its composer has no draft persistence, the message returns to the tail of the queue instead, so neither the draft nor the message is lost. Draft storage has no reasoning or service-tier fields, so those captured selections are not carried on the draft path.
7. A paused queue that becomes empty while a turn runs stays paused. A message taken out of it and submitted again therefore still waits for Resume. The pause of an empty queue ends with Resume or with the turn.
8. Files that main published for the item, as it does for a remote submission, stay retained for the window that took the item out. Only that window may enqueue them again. They are released when it does, or when the window closes or returns to the pool.

### Removed

| Layer | Removed |
|---|---|
| Main service | `editors`, `beginEdit`, `releaseEdit`, the `consumeEditId` input of `enqueue`, the window-destroyed and released-to-pool restore, and the `editing` flag in published snapshots |
| IPC | `ai.followups.begin_edit`, `ai.followups.release_edit`, the `consumeEditId` parameter |
| Shared types | `ComposerFollowupQueueItem.editing` |
| Renderer hook | `FollowupEditLease`, `releaseEdit`, `consumeEdit`, `retainEdit`, `getActiveEditLease`, `settleRetainedEdit`, and the lock cleanup effects |
| Composers | The release, consume and retain call sites in `ChatComposer.tsx`, and `queuedEditOwnership` in `AgentComposer.tsx` |
| Dock | The Editing badge and the disabled steer action on composer queue items. Both stay for Pi Durable native follow-ups, which share the dock |
| Remote access | The `editing` state and the edit-lock conflict that `AgentFollowupService` reports for composer queue items |

### Unchanged

The queue stays main-owned and memory-only. Cross-window snapshots, compare-and-swap reorder, steer and draining without a window keep their contracts from #25862. Pause changes only as step 7 describes. Pi Durable native follow-up editing, owned by [the Pi Durable queue note](../../implemented/feature/2026-11-26-pi-durable-queue.md), is not touched. A resubmitted message captures its chat target at submission, like every queued payload under [the Cherry Cloud ownership note](../../implemented/architecture/2026-11-08-cherry-cloud-ownership-convergence.md).

### Relation to remote follow-ups

[The remote follow-up steering note](../../implemented/feature/2026-12-28-remote-followup-steering.md) keeps its wire contract, optimistic concurrency, upload retention and the rule that a renderer may only round-trip a `prePublishedPart` that main published. This proposal replaces the Desktop editor lease described there. The trust anchor moves from the item under edit to the files retained for the window that took the item out (step 8), and a remote client sees the item leave the queue where it saw the state `editing`. Durable queues still report `editing`.

## Alternatives considered

- **Keep the lock and hold it while a tab is hidden.** Rejected: it repairs one path. The conversation-switch duplicate remains, and every future lifecycle path can separate the lock from the copy again.
- **Keep the lock under one hook-owned edit session that stashes the ordinary draft.** Rejected: leaving a conversation must end the session, and ending it sends the original. A lock that never ends implicitly needs sessions that outlive the composer, recovery for orphaned locks and a rule for closed windows.
- **Write the composer content back into the clicked item's slot when the composer is not empty (#21863).** Rejected: content the user never submitted enters the auto-send queue.
- **Keep the ordinary draft underneath and show the edit as a temporary draft, as main does since #30358.** Rejected: the temporary draft depends on the lock, so every path that ends the lock still sends the original and discards the edit.
- **Hold the pause with a runnable copy of the item left in the queue.** Rejected: a queued copy can be dispatched, which is the defect being removed. The pause is kept on the queue record instead.
- **A per-item hold flag that keeps the item queued but never auto-sent.** Not chosen: it survives a closed window but adds queue state and a release control. Revisit it if losing an edited draft on window close proves costly.
- **Inline editing in the queue row.** Rejected: each row would need a second editor for tokens, attachments and model controls.

Codex, Gemini CLI and Zed's move-to-composer action remove the item on edit. Gemini CLI allows it only when the input is empty.

## Acceptance criteria

- AC1 — Clicking Edit on a queued follow-up removes it from the queue in every window and loads its text, tokens, attachments and captured selections into the composer; the dock shows no editing marker. (verification: main unit + renderer)
- AC2 — After Edit, hiding and re-showing the tab, or switching to another conversation and back, dispatches nothing, and the content is still in that conversation's composer on return. (verification: renderer + Electron)
- AC3 — Submitting the edited content enqueues exactly one item at the tail while a turn runs and sends exactly one message while idle; the original text is never dispatched. (verification: renderer + Electron)
- AC4 — Edit on an item that main is already dispatching, or that another window removed first, leaves both the composer and the queue unchanged. (verification: main unit + renderer)
- AC5 — Outside a sent-message edit, Edit while the composer holds non-whitespace text, tokens other than a knowledge base selection, or attachments changes neither the composer nor the queue and shows a notice translated in every shipped locale. (verification: renderer + i18n check)
- AC6 — When the composer has left the conversation before main confirms the removal, the content appears as that conversation's draft and not in the conversation now shown. If that conversation already holds a saved draft, or its composer cannot persist drafts, the saved draft is unchanged and the message is queued again. (verification: renderer)
- AC7 — Closing a window never dispatches a message that was taken out for editing, and items still queued drain without a window. (verification: main unit)
- AC8 — `ai.followups.begin_edit`, `ai.followups.release_edit`, the `consumeEditId` parameter and the composer queue item's `editing` flag no longer exist in the IPC schema, the main service or the renderer hook. (verification: typecheck + source search)
- AC9 — Pi Durable native follow-up editing behaves as before. (verification: existing `NativeQueuedFollowups` and `followups` tests)
- AC10 — Input that reaches the composer between the click and main's confirmation is kept. The message is back in the queue exactly once, the notice is shown, and nothing is dispatched twice. (verification: renderer)
- AC11 — Editing the last item of a paused queue while a turn runs and submitting it again dispatches nothing when the turn ends; Resume then dispatches the revision exactly once. An emptied paused queue does not stay paused after the turn. (verification: main unit)
- AC12 — A follow-up whose files main published can be edited and submitted again from the window that took it out. Another window cannot enqueue those file references, and they are released when the editing window closes. (verification: main unit)

## Risks

- **Edit-target switching changes.** #21863 let a user click Edit on B while editing A and returned A′ to its slot. That now needs a submit first. A refused Edit discards nothing, which was the complaint in #21855.
- **Window close loses the edited draft.** A message taken out for editing is a memory-only draft. Closing the window or quitting drops it, where the lock returned it to the queue and sent it unedited.
- **Other windows lose the marker.** They see the item disappear instead of an Editing badge.
- **Agent deliveries stop waiting.** A cross-Session delivery yields only to runnable queued items, so it no longer waits for a message that is being edited.
- **Tests are replaced.** Lock tests in the hook, both composers and the main service are deleted for removal tests. The smoke spec `tests/e2e/smoke/queuedFollowupEditing.test.ts` asserts the #21863 write-back and must be rewritten.
- **A refused late Edit loses the queue position.** When input arrives while the removal is pending, the message returns to the tail under a new id.
- **Pause outlives an emptied queue.** Until the turn ends, a follow-up submitted after the queue emptied also waits for Resume, whether the queue emptied through Edit, removal or steer.
- **Remote identity is not kept.** A follow-up submitted by a remote client and edited on the desktop is submitted again as a new message, without the message id main assigned to the remote submission.
- **Draft-cache overlap.** The composer layer builds on the draft service from #30358. Open PR #25550 changes draft persistence and can conflict with it.
