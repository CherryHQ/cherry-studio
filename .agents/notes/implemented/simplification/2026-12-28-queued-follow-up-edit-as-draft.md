# Agent Note: Editing a queued follow-up turns it back into a composer draft

Status: implemented

English | [中文](2026-12-28-queued-follow-up-edit-as-draft.zh.md)

## Problem

A user who clicks Edit on a queued follow-up expects that message to stay unsent until they submit it again. The earlier design could not guarantee that.

Edit kept the item in the main-owned queue under a window-owned edit lock (`editors` in `src/main/ai/ComposerFollowupQueueService.ts`) and showed its content in the composer as a temporary draft over the conversation's ordinary draft (`queuedEdit` in `src/renderer/components/composer/variants/shared/useTemporaryDraft.ts`). The renderer mirrored the lock in volatile refs (`src/renderer/components/composer/useFollowupQueue.ts`). One message therefore existed twice during an edit, and the two copies had different lifetimes. The lock ended whenever the hook's effects were cleaned up, and the temporary draft did not outlive it:

- **Tab hidden.** Tabs are kept alive with React `<Activity>` (`src/renderer/components/layout/KeepAliveActivity.tsx`). Hiding a tab ran the hook's cleanup, which called `ai.followups.release_edit`. Main dispatched the unedited original as soon as the turn was done. On return the composer dropped the temporary draft and showed the ordinary draft again.
- **Conversation switch.** Switching conversations ran the same cleanup in both composers, with the same result.

In both cases the edit was lost and the message the user chose to edit was sent anyway. Before #30358 the Chat composer kept the edited text as the conversation's draft instead, so the same paths sent the message twice.

One older defect came from the same structure. An item whose dispatch was already in flight could be both sent and loaded into the composer, because the message-edit branch of `editItem` restored the item before `ai.followups.remove` settled.

## Decision

### Behavior

Edit removes the item from the queue and makes its content the conversation's ordinary composer draft.

1. The renderer calls `ai.followups.remove` with a `forEdit` marker and waits for the result. Main removes the item atomically and refuses an item that is being dispatched or is already gone. Until the result arrives, another Edit in the same conversation is ignored.
2. Only after a successful removal does the renderer load the item's text, tokens, attachments, and captured model, knowledge and reasoning selections into the composer. A refused removal changes nothing.
3. From then on the content is an ordinary draft. Tab hiding, conversation switches, input-history preview and sent-message editing treat it under their existing draft rules. Only an explicit submit sends it: a busy conversation enqueues one new item at the tail, an idle conversation sends directly. Repeating the submit while the first one is still being accepted does not queue a second copy.
4. Edit is refused when the composer holds non-whitespace text, tokens or attachments. A knowledge base selection alone does not count as input. The composer and the queue stay unchanged and a localized notice asks the user to send or clear the current input first. The same check runs again when main confirms the removal. If input arrived in between, the composer keeps it, the message returns to the tail of the queue as a new item, and the notice is shown.
5. A composer that is editing a sent message is exempt from step 4 and keeps its earlier rule: Edit removes the item and replaces the editor content, in the order of steps 1 and 2.
6. If the composer has left the conversation before main confirms the removal, the content becomes that conversation's draft. When that conversation already holds a saved draft, or its composer has no draft persistence, the message returns to the tail of the queue instead, so neither the draft nor the message is lost. Draft storage has no reasoning or service-tier fields, so those captured selections are not carried on the draft path.
7. A paused queue that becomes empty while a turn runs stays paused. A message taken out of it and submitted again therefore still waits for Resume. The pause of an empty queue ends with Resume or with the turn.
8. Files that main published for the item, as it does for a remote submission, stay retained for the window that took the item out. Only that window may enqueue them again. They are released when it does, or when the window closes or returns to the pool.

Outside a sent-message edit the removed item is written to the conversation's stored draft, and the draft binding from #30358 projects it into the editor. A hidden `<Activity>` tab still owns its conversation: a removal confirmed while the tab is hidden appears in its editor when the tab is shown again, and only a discarded Activity or a conversation switch takes the late-confirmation path of step 6.

### Removed

| Layer | Removed |
|---|---|
| Main service | `editors`, `beginEdit`, `releaseEdit`, the `consumeEditId` input of `enqueue`, the window-destroyed and released-to-pool restore, and the `editing` flag in published snapshots |
| IPC | `ai.followups.begin_edit`, `ai.followups.release_edit`, the `consumeEditId` parameter |
| Shared types | `ComposerFollowupQueueItem.editing` |
| Renderer hook | `FollowupEditLease`, `releaseEdit`, `consumeEdit`, `retainEdit`, `getActiveEditLease`, `settleRetainedEdit`, and the lock cleanup effects |
| Composers | The release, consume and retain call sites in `ChatComposer.tsx`, and `queuedEditOwnership` in `AgentComposer.tsx` |
| Dock | The Editing badge and the disabled steer action on composer queue items. Both stay for Pi Durable native follow-ups, which share the dock |
| Remote access | The `editing` state and the edit-lock conflict that `AgentFollowupService` reported for composer queue items |

### Unchanged

The queue stays main-owned and memory-only. Cross-window snapshots, compare-and-swap reorder, steer and draining without a window keep their contracts from #25862. Pause changes only as step 7 describes. Pi Durable native follow-up editing, owned by [the Pi Durable queue note](../feature/2026-11-26-pi-durable-queue.md), is not touched. A resubmitted message captures its chat target at submission, like every queued payload under [the Cherry Cloud ownership note](../architecture/2026-11-08-cherry-cloud-ownership-convergence.md).

### Relation to remote follow-ups

[The remote follow-up steering note](../feature/2026-12-28-remote-followup-steering.md) keeps its wire contract, optimistic concurrency, upload retention and the rule that a renderer may only round-trip a `prePublishedPart` that main published. This decision replaced the Desktop editor lease that note relied on. The trust anchor moved from the item under edit to the files retained for the window that took the item out (step 8), and a remote client sees the item leave the queue where it saw the state `editing`. Durable queues still report `editing`.

## Alternatives considered

- **Keep the lock and hold it while a tab is hidden.** Rejected: it repairs one path. The conversation-switch duplicate remains, and every future lifecycle path can separate the lock from the copy again.
- **Keep the lock under one hook-owned edit session that stashes the ordinary draft.** Rejected: leaving a conversation must end the session, and ending it sends the original. A lock that never ends implicitly needs sessions that outlive the composer, recovery for orphaned locks and a rule for closed windows.
- **Write the composer content back into the clicked item's slot when the composer is not empty (#21863).** Rejected: content the user never submitted enters the auto-send queue.
- **Keep the ordinary draft underneath and show the edit as a temporary draft, as main did after #30358.** Rejected: the temporary draft depended on the lock, so every path that ended the lock still sent the original and discarded the edit.
- **Hold the pause with a runnable copy of the item left in the queue.** Rejected: a queued copy can be dispatched, which is the defect being removed. The pause is kept on the queue record instead.
- **A per-item hold flag that keeps the item queued but never auto-sent.** Not chosen: it survives a closed window but adds queue state and a release control. Revisit it if losing an edited draft on window close proves costly.
- **Inline editing in the queue row.** Rejected: each row would need a second editor for tokens, attachments and model controls.

Codex, Gemini CLI and Zed's move-to-composer action remove the item on edit. Gemini CLI allows it only when the input is empty.

## Consequences

- **Edit-target switching needs a submit.** #21863 let a user click Edit on B while editing A and returned A′ to its slot. Edit on B is now refused until the composer is sent or cleared. A refused Edit discards nothing, which was the complaint in #21855.
- **Window close loses the edited draft.** A message taken out for editing is a memory-only draft. Closing the window or quitting drops it, where the lock returned it to the queue and sent it unedited. A window that closes before the removal result reaches it is the same case, because step 6 needs a live window. Main keeps no record of a removed message and has no restore on close, since a restored message would be sent unedited. It tracks only the files of step 8 and releases them.
- **Other windows have no marker.** They see the item disappear instead of an Editing badge.
- **Agent deliveries do not wait.** A cross-Session delivery yields only to runnable queued items, so it does not wait for a message that is being edited.
- **Some paths still send unedited content.** An item whose removal is confirmed after input arrived, after the composer left a conversation that holds a saved draft, or in an Agent launch composer without draft persistence returns to the queue and is dispatched as queued.
- **A returned item loses its queue position.** It is enqueued at the tail under a new id.
- **Pause outlives an emptied queue.** Until the turn ends, a follow-up submitted after the queue emptied also waits for Resume, whether the queue emptied through Edit, removal or steer.
- **Remote identity is not kept.** A follow-up submitted by a remote client and edited on the desktop is submitted again as a new message, without the message id main assigned to the remote submission.
- **Lock tests are gone.** The hook, composer and main-service suites assert removal, refusal and draft recovery, and `tests/e2e/smoke/queuedFollowupEditing.test.ts` covers tab hiding and explicit resubmission where it asserted the #21863 write-back.

## Verification

- AC1 — `npx vitest run src/main/ai/__tests__/ComposerFollowupQueueService.test.ts` and `npx vitest run src/renderer/components/composer/__tests__/useFollowupQueue.test.tsx`: the published snapshot drops the item for every subscriber, and the composer receives text, tokens, attachment bytes and selections only after the removal is confirmed.
- AC2 — `npx vitest run src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`, the same for `AgentComposer.test.tsx`, and `pnpm playwright test tests/e2e/smoke/queuedFollowupEditing.test.ts`: with a real `KeepAliveActivity`, a removal confirmed before hiding, while hidden or after switching conversations dispatches nothing and returns to its own conversation; in Electron the hidden Chat tab drains only the other queued item and keeps the edited draft.
- AC3 — the same composer suites and smoke spec: a busy conversation receives one new tail item and an idle one sends once, a repeated submit during the first enqueue adds nothing, and in Electron no request ever contains the original text.
- AC4 — `ComposerFollowupQueueService.test.ts` and `useFollowupQueue.test.tsx`: removal of a dispatching or already removed item returns false and leaves the ordinary editor and the sent-message editor untouched.
- AC5 — `useFollowupQueue.test.tsx`, both composer suites, `pnpm i18n:check` and the smoke spec: text, a token or a file blocks Edit with the notice, a knowledge base selection or whitespace alone does not, a sent-message edit takes the item, and all 18 locale catalogs carry the notice.
- AC6 — `useFollowupQueue.test.tsx` and both composer suites: a removal confirmed after a switch or unmount lands in the origin conversation's draft cache with its files and knowledge selection; with a saved draft already there, or in an Agent launch composer without persistence, the saved draft is unchanged and the message is queued again.
- AC7 — `ComposerFollowupQueueService.test.ts`: releasing or destroying the editing window dispatches nothing, and the remaining item drains through the background listener.
- AC8 — `git grep -nE "begin_edit|release_edit|consumeEditId" -- src tests packages` returns nothing, and scoped `tsc --noEmit` projects over the changed main, shared and renderer files pass.
- AC9 — `npx vitest run src/renderer/components/composer/__tests__/NativeQueuedFollowups.test.tsx`, `npx vitest run packages/agent-runtime-pi-durable/tests/followups.test.ts` and the Work Agent case of the smoke spec: native follow-ups keep the Editing badge, the disabled steer action and save and cancel.
- AC10 — `useFollowupQueue.test.tsx` and both composer suites: text typed while the removal is pending stays in the editor and in the stored draft, the message is enqueued once at the tail, the notice is shown once and nothing is sent.
- AC11 — `ComposerFollowupQueueService.test.ts`: after the last paused item is taken out and its revision enqueued, the end of the turn dispatches nothing and Resume dispatches the revision once; an emptied paused queue is dropped when the turn ends.
- AC12 — `ComposerFollowupQueueService.test.ts` and `npx vitest run src/main/services/remoteAccess/__tests__/agentFollowups.test.ts`: the window that took a remote follow-up out enqueues its published files again, another window is refused, and destroying or pooling the window releases the file retentions.
