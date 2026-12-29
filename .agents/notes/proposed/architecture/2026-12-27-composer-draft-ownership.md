# Agent Note: One ordinary composer draft per conversation in each window

Status: proposed

English | [中文](2026-12-27-composer-draft-ownership.zh.md)

## Problem

Open one Agent session in Work and Scheduled tasks. Extend a sentence in the second tab, return to the first and send. Which sentence goes out? Today reopening, sending and deciding whether it is safe to close can each consult a different representation. Two tabs can agree about the last cache write while displaying different content.

Every view of a conversation in one renderer should resume, send and protect the same unsent message. Returning to an old tab must show the latest edit before the user types again.

## Current behavior and evidence

The window already has one memory key per conversation. The split happens **after** reading it. These roles overlap in time and cover different fields, so counting references as complete drafts would overstate the problem.

| Location under `src/renderer/components/composer/` | What it retains or reads | Why it matters |
| --- | --- | --- |
| `variants/ChatComposer.tsx` and `variants/AgentComposer.tsx` | `initialDraftRef` seeds text, tokens and tools. Each mounted variant then owns `text` and `draftTokens`. | Chat bumps `draftTokenRevision` for token changes. Agent also writes `draftTokensRef`, which has no reader. Neither variant subscribes to ordinary edits in another tab. |
| `ComposerSurface.tsx` and `ComposerSurfaceRuntime.tsx` | The fallback reads props. The rich surface holds a Tiptap document, `textRef` and the last serialization in `lastSerializedDraftRef`. | `getDraft()` reads the live document when available. Managed token synchronization suppresses `onTokensChange`, so the document can be ahead of React. |
| `tools/ComposerToolProvider.tsx`, `useComposerKnowledgeBaseScope`, `useChatMentionedModels` and `AgentComposer` | Files, resolved models and Knowledge Bases, saved IDs, skill picks and command intent | Payload construction joins these fields with a separately serialized document. An incomplete join can omit a token or block a file send. |
| `variants/chat/chatDraftCache.ts` and `variants/agent/agentDraftCache.ts` | Both receive effect writes and final serializations. Chat also writes on topic switches. | `ChatDraftPresenceManager` asks mounted readers first. `AgentDraftRevisionManager` guards final writes. Neither manager stores a message. |
| `useInputHistory.ts` and the variants | `draftBeforeHistoryRef`, `inputHistoryToolsRef`, `savedDraftBeforeEditingRef` and `QueuedEditOwnership.ordinaryDraft` | These save earlier content for restoration. Copying it back can erase edits made elsewhere during the temporary operation. |

The [stale-tab regression](../../archived/bug-fix/2026-12-24-agent-composer-draft-revision.md) explains why deleting the final flush alone loses managed tokens. The [token restoration regression](../../archived/bug-fix/2026-11-03-composer-token-restore.md) shows how a missing token seed can expose a chip's prompt as prose.

After sending, both variants use `isSameComposerSerializedDraft`, which ignores offsets and payloads. Chat's `clearPersistedDraftRevision` separately matches text and ordered token IDs. Neither can distinguish a newly retyped message from the original. Yet `ChatComposer.test.tsx` also requires a late image to survive queue acceptance while the submitted text disappears. A blanket revision mismatch check would keep both.

## Bounded context and domain model

An **ordinary draft** is the unsent content for the next message. Follow the [data selection guide](../../../../docs/dev/references/data/system-selection-guide.md). Chat uses `chat.composer_draft.${topicId}` with the existing `scopeKey` fallback. Agent uses `agent.composer_draft.session_${sessionId}` with the product session ID. Tab, placement, Assistant, Agent, Workspace and runtime thread do not partition it. A composer without a conversation or fallback key stays local.

Keep the [serialized document contract](../../implemented/feature/2026-11-08-composer-markdown-live-preview.md). One immutable snapshot contains text, ordered tokens with offsets and payloads, files by `fileTokenSourceId` and `knowledgeBaseIds`. Chat adds `mentionedModelIds` and `modelMultiSelectMode`, including explicit empty multi-selection. Agent adds `agentId`, `workspaceKey`, `shouldValidateSkills` and `commandIntent`.

A history preview, message edit, launch instruction or leased queue edit has its own target and lifetime. The submitted payload and an incoming [window handoff](../../implemented/feature/2026-10-27-selection-agent-window.md) are immutable inputs to an operation. None can later save a replacement copy of the ordinary draft. Approval answers, sent history, queue storage and persisted messages keep their owners.

## Ownership and boundaries

`ComposerDraftService` is the sole writer to the two existing renderer memory key families. `CacheService` holds the sole ordinary snapshot. The service retains only binding and pending-operation metadata. A binding identifies the conversation and the current editing target.

```text
textarea / Tiptap / tools / handoff
               | explicit changes
               v
     ComposerDraftService ----> CacheService (one value per key)
                                      | keyed reads and notifications
                 +--------------------+--------------------+
                 v                    v                    v
         editor and tools       send / enqueue      badge / close guard
```

The editor owns selection, IME composition and undo. Tool controls resolve IDs to current records. Variants own capability checks and payload construction. Keep [volatile subscriptions](../../implemented/bug-fix/2026-12-26-composer-volatile-subscription-isolation.md) separate.

`TopicDraftIndicator` in `TopicListBody.tsx` subscribes only to `hasChatDraftContent`. Text, tokens, files, Knowledge Base IDs or explicit model IDs count. Multi-select mode alone does not. `SubWindowControls` also checks for a nonempty temporary edit before returning to the main window. `SelectionAgentConversation` observes nonblank text, tokens or files and reads the snapshot at transfer time.

## Invariants

- Every semantic edit publishes one coherent snapshot synchronously, including token-only changes. An attachment and its chip enter or leave together. A rejected insertion leaves both unchanged.
- A mount, render, visibility change, tool lookup, projection or teardown cannot publish old content. Only an explicit change may replace the ordinary draft. Reading a snapshot never refreshes its lifetime.
- The originating key, editing target and revision travel with asynchronous work. Equal text or token IDs cannot prove ownership. An edit from A to B and back to A is newer than the submitted A.
- Applying a snapshot never generates a second edit. Switching keys or replacing a document from another tab resets incompatible undo history. Local typing preserves the caret and undo.

## Lifecycle, failure, and recovery

| Event | Required result |
| --- | --- |
| Open, hide, resume, close | Read the current key before accepting input. Suspend expiry while an editor retains the conversation, including a hidden `KeepAliveActivity`. Start the existing 24-hour TTL on final release or a write with no editor. Badges do not retain drafts. Expiry drops idle content and presence. |
| Type, paste, dictate or change tools | Use one text-and-token serialization per committed edit. Reconcile managed tokens and associated fields before publishing. Preserve unresolved IDs while catalogs load. Reject stale replacements such as a prefill confirmed after switching conversations. |
| Switch Agent or Workspace | Keep text and attachments. Revalidate skills against the current scope, exclude unsupported tokens and their prompt text together, and drop incompatible command intent on Agent change. A Workspace change alone preserves a matching command. |
| Preview history | Browsing leaves the ordinary draft intact. ArrowDown exits to the latest underlying target. Editing or explicitly selecting a Chat model adopts the preview into that target. If a peer updated the underlying draft during preview, preserve that newer revision and keep the preview editable separately. Sending the preview resets navigation on success and leaves the underlying draft available. |
| Edit a message, launch instruction or queued item | Only the active target receives edits. On cancellation, success or lease release, reveal the latest ordinary draft. Failure retains the editable target. A late completion cannot consume a replacement lease. |
| Send, steer, enqueue or run a command | Build from one snapshot before the first await. Acceptance consumes only the submitted content at the originating key, even after switching away. Retain conversation selections. Rejection or throw leaves the draft available. |
| A generated image arrives during Chat enqueue | Append to the originating key. If the only intervening changes were these appends, consume the submitted portion and retain the new files and chips with rebased offsets. Any other edit protects the newer snapshot in full. |
| Agent Workspace preparation fails after optimistic clear | Restore the submitted snapshot if the cleared state is untouched. Otherwise append it once after newer input at the original key. A success leaves subsequent typing alone. |
| Receive a window handoff | Keep the existing one-shot inbox until the session can take it. Append once to the latest draft in arrival order, shifting token indices and offsets, restoring blobs and merging Knowledge Base IDs. Failed transfer leaves the source window and draft available. |

## Falsifiable assumptions and revisit conditions

This assumes a single renderer can order edits synchronously. If two windows must co-edit or a restart must recover unsent input, revisit ownership and attachment lifetime. If any tool still relies on an unmount read to capture its last edit, switching immediately after using it will lose data. Require that test to pass before removing the old writer. Never run both writers together.

## Alternatives considered

The smallest patch would extend the Agent revision guard to Chat and keep final flushes. It protects some closes while leaving a resumed editor able to send stale content. Making Tiptap the owner would require an editor for a cold input, a closed topic or a pending transfer. A second map mirrored to Cache would introduce another write order to reconcile.

## Proposal

Ship one renderer change covering both variants and their shared surface. It spans more than eight files and adds one renderer service. Splitting the write paths across releases would leave two owners for the same fields.

1. Add `src/renderer/services/ComposerDraftService.ts` with keyed reads, subscriptions, editor retain/release, atomic edits and conditional settlement. Use the raw immutable cache value's identity as the revision. Allocate a fresh value for a changed draft, never reinstall a historical object, and read back the stored identity after Cache deduplication. A missing entry has a stable empty view. Keep validation in the variant adapters. The component binding uses `ActivityLifecycleContext.onSuspendedCleanup` like `useRichTextEditorKernel`. Only the first retain and last release change the TTL.
2. Bind both variants and `ComposerToolProvider` to that snapshot. Submit one full change for typing, picker, paste, quote, prefill and file actions. Derive tool selections from the result. Use [React's external store subscription](https://react.dev/reference/react/useSyncExternalStore) with stable selected values. Apply peer revisions through [silent Tiptap replacement](https://tiptap.dev/docs/editor/api/commands/content/set-content). Skip the originating editor's own revision. During IME composition, defer appends and settlement until committed input is published. Never replay a deferred replacement against a changed binding or revision.
3. Remove ordinary draft mirrors, effect persistence, teardown serialization, the separate Agent revision map and mounted ordinary-content readers. Keep temporary edit presence as a boolean. As in [Telegram Desktop's separate local and edit keys](https://github.com/telegramdesktop/tdesktop/blob/dev/Telegram/SourceFiles/data/data_drafts.h), distinguish the destination of an edit from the conversation it appears in. Return by reading the current destination.
4. Replace content comparisons in both send paths with the captured revision. For pending Chat submissions, advance the eligible revision only on a tagged late image append to the still-matching revision. Track its new file IDs until settlement. Release pending metadata on every outcome. Keep the existing queue leases and handoff format.

## Compatibility and migration

Keep cache keys, value shapes, token policies, IPC and database formats. No new dependencies, accounts, configuration or data migration. The TTL now measures time without a retained editor. Chat queued edits and direct history submissions explicitly protect the underlying draft. Roll back the renderer change as a unit. Reloading a window still loses memory-only drafts.

Run `pnpm test:renderer ComposerDraftService.test.ts chatDraftCache.test.ts agentDraftCache.test.ts composerDraft.test.ts ComposerSurface.test.tsx ComposerSurface.lazy.test.tsx ComposerSurface.coldInput.test.tsx ComposerSurfaceRuntime.test.tsx ComposerToolRuntime.test.tsx` and `pnpm test:renderer ChatComposer.test.tsx AgentComposer.test.tsx useInputHistory.test.ts useFollowupQueue.test.tsx useComposerKnowledgeBaseScope.test.tsx useComposerPrefill.test.tsx Topics.test.tsx SubWindowControls.test.tsx SelectionAgentConversation.test.tsx useConversationNavigationOwner.test.tsx`. Record [fault evidence](../../../../docs/dev/references/testing/README.md#fault-evidence-for-new-or-materially-changed-business-tests) against the assertions below. Use `pnpm dev` for the two-tab and window checks.

## Acceptance criteria

- AC1 — Extend a sentence in a second tab on the same Work session. Resume the first and type a suffix. After an Agent switch, close either tab and reopen. Both views and the next submission include both edits. Other sessions and Chat topics stay unchanged. (verification: Electron)
- AC2 — Two views of one Chat topic show the same text, duplicate quotes in order, files, Knowledge Bases and explicit model selection after docking or switching topics. Undo cannot import another topic's text. (verification: renderer)
- AC3 — Changing only a token offset or payload, removing a file or rejecting an over-limit chip leaves the editor, tools and immediately submitted parts consistent, even across an immediate remount. (verification: renderer)
- AC4 — Cold input, Chinese IME composition, deferred paste and a Markdown preview rebuild preserve committed text and chips exactly once. Applying a local edit leaves the caret in place. (verification: Electron)
- AC5 — Pending model or Knowledge Base loads cannot erase saved choices. Agent and Workspace changes retain valid files and skills, remove unsupported prompt text and invalidate only incompatible commands. (verification: renderer)
- AC6 — Sending a history preview or completing a queue edit reveals the underlying unsent draft. Changes made in another tab during a preview, message edit, launch or queue edit survive. Failed edits remain retryable and a new lease survives an old completion. (verification: renderer)
- AC7 — Deferred send, enqueue, steer and command acceptance consume only the original submission. A return to identical text after an edit survives. Rejection, cancellation and thrown errors preserve retryable input. (verification: renderer)
- AC8 — Enqueue text, switch topics, finish an earlier image read and accept the enqueue. Reopening the origin shows just the unsent image, with one file and one chip. The destination is untouched. (verification: renderer)
- AC9 — Failed optimistic submission during Workspace preparation restores the original once after any newer typing, including when the submitting editor has closed. (verification: renderer)
- AC10 — After 25 hours a retained draft still protects window return, including behind an empty message edit. After final release and 24 hours without edits, the idle draft and indicator expire even with a topic row mounted. (verification: renderer)
- AC11 — Transferring from the selection window to an open, hidden or absent target appends text, quotes, files and Knowledge Bases once. A failed transfer keeps the source intact. (verification: Electron)

## Risks

The largest loss risk is a managed token change that bypasses the single edit event. Exercise the real surface and tools together, including an immediate tab switch. The main cost is synchronous work on large drafts. Reuse the editor's serialization, share unchanged arrays and blob references, and measure typing with many open topics. Work per keystroke must stay confined to the edited key.
