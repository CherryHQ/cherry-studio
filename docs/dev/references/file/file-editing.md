---
description: Independent file editing drafts, conditional persistence, revalidation, and retained draft recovery
sources:
  - src/main/services/file/FileEditService.ts
  - src/renderer/services/fileObservation
  - src/renderer/services/fileEdit
  - src/renderer/hooks/useFileEditSession.ts
  - src/renderer/hooks/useFileSize.ts
  - src/renderer/components/FileEditSessionProvider.tsx
  - src/shared/ipc/schemas/fileEdit.ts
---

# File Editing Sessions

English | [中文](file-editing.zh.md)

## Ownership

`FileEditSessionProvider` creates a window-owned `FileEditSessionManager`. `useFileEditSession(handle, ownerId)` subscribes to its snapshots; the hook owns no draft, save timer, or SWR cache.

| Owner | Responsibility |
|---|---|
| Renderer manager | Independent drafts, disk baselines, revisions, save queues, attachment generations, mutation barriers, and retained draft inventory |
| Editor | Interactive document and undo history; callbacks carry attachment and document generations |
| `FileEditService` | Window-owned edit leases, pinned filesystem targets, and conditional writes |
| `FileObservationService` | Shared native observation independent of directory tree demand |

Notes, each Skill, and each Agent artifact surface use distinct stable owner IDs. The registry matches an owner plus the exact handle kind and locator. Reopening that locator within the same owner restores a retained draft. A replacement attachment invalidates its predecessor's callbacks. Different owners, path aliases, and entry/path handles do not share drafts or elect a writer. Recovery actions address the unique `sessionId`, not a filesystem path.

## Persistence contract

| Route | Contract |
|---|---|
| `file.edit.open` | Resolve a handle, enforce path policy, pin its target, and return an opaque `editId` |
| `file.edit.read` | Return a bounded coherent binary snapshot and the hash of those exact bytes |
| `file.edit.write` | Commit bytes against a mandatory expected version/hash; return the new baseline or throw |
| `file.edit.close` | Stop admission, settle accepted reads/writes, and release the lease and temporary-entry retention |

Main resolves the original filesystem locator with asynchronous `realpath`, without first collapsing dot segments. It keeps the resolved target private and checks the locator again for subsequent reads and writes. Retargeting a symlink or moving an entry invalidates the old lease. Writes replace the resolved target while preserving a final symlink. Raw path access must pass managed-storage policy checks for both the requested address and the actual target. This pins an address, not an inode identity across arbitrary external replacements.

The 8 MiB limit applies before and during loading. An already-open editor can grow beyond that limit. The codec preserves UTF-8 BOM and LF/CRLF, and rejects unsupported encoding or mixed line endings. Opening or changing editor mode does not serialize an untouched rich document back to disk.

A successful write returns the new baseline and `metadataRecoveryPending`; a metadata finalization failure must not replay committed bytes. A failed write throws an `IpcError` and the renderer keeps the draft. There is no receipt protocol: a reply is lost only when a process dies, and a retry against the old baseline that finds the same bytes on disk adopts them as saved.

`flush()` captures the current draft and revision immediately. Its target waits behind older writes and cannot be replaced by a later edit. Undoing to the previous disk text while a different save is pending still requires a subsequent write. Autosave debounces unsent edits. Confirmed saved sizes also invalidate metadata size gates, so a draft that grows beyond the loading limit cannot retain a stale Copy content action. A lease can turn autosave off with `setAutoSave(false)`; edits then wait for an explicit `flush()`, while detachment and release still save them. Entering a save failure, conflict, or sealed state cancels any pending autosave timer, including one created by typing during an earlier save. The draft and explicit retry remain available; already accepted writes retain their queue order.

Entry writes, entry rename/delete/cleanup, and path mutations coordinate in entry-lock → path-mutex order. Hash validation detects changed bytes even when size and timestamps match. Independently opened editors can both edit; a stale save reports a conflict and retains its local draft. Atomic replacement does not provide compare-and-swap against arbitrary external programs between validation and rename.

## Replacement and mutations

If the current acquisition fails before an editing instance exists, `flush()` and `discard()` complete without work so navigation can continue. Loading acquisitions still reject these commands; errors on an existing instance retain its normal draft and write-ordering protections. `reload()` and `keepLocal()` require an instance.

`documentEpoch` changes for an initial document or explicit replacement, not ordinary edits or saves. Notes mount editors by session/epoch. Programmatic rich-editor hydration is silent. A separate binding generation rejects callbacks from replaced attachments or before a mutation barrier while preserving the current document and undo history.

`discard()` settles writes and restores the confirmed baseline. `reload()` settles writes before adopting a new disk document. `keepLocal()` seals input, captures the draft, reads a fresh baseline, and conditionally saves the captured text. Failure retains the draft.

`prepareMutation()` seals all retained sessions in the window and flushes verified targets that are not already in conflict or save failure. Parked sessions keep their drafts on the recovery surface and do not block other files. Composition, concurrent transitions, and a flush that fails during preparation block it. New acquisitions wait; interrupted acquisitions release their stale leases and retry. This conservative window-wide barrier avoids inferring affected resources from path prefixes.

After a successful rename, move, or deletion, the caller completes the idempotent barrier with `finish({ displacedPaths })`. Matching path sessions, including detached drafts and files under a displaced directory, lose their bindings and Main leases without rereading the old target. When finishing without a confirmed outcome, the manager checks retained targets. A confirmed surviving target can resume. A missing or retargeted target is retired, and a temporary verification failure keeps the target read-only. The caller opens the destination as a new editing instance.

## Revalidation

Each editing instance acquires [file observation](./file-observation.md) directly, independently of directory tree expansion. Notes and Skills do not forward tree events to editors. The initial read attempts observation activation first; if observation fails, a coherent file read remains available without certifying automatic updates; revalidation also runs on reattachment and on an invalidation that file observation reports when focus or a visible-document transition finds the target moved. Detached drafts release observation after a ten-second grace period once accepted saves settle; they keep their draft and recovery state. A retained instance revalidates after pending writes settle and before acquiring an editable binding. Notifications invalidate knowledge; they never supply a replacement draft. Save correctness relies on conditional writes even when notifications are delayed or absent.

Revalidation coalesces notifications into one in-flight read. A reread checks its observation version, read generation, draft revision, pending writes, and mutation barrier before adopting a result. Clean content can refresh; dirty content remains in memory and differing disk bytes set a conflict. Notifications deferred during a save or barrier are revalidated when the session becomes available.

A transient observation read failure is logged and leaves freshness unknown. It does not erase the draft or create a save failure. A missing or retargeted lease retires the session. A temporary failure during reacquisition or mutation settlement keeps the binding read-only until a successful check. An explicit refresh can retry verification of a surviving session. Actual save failures retain their separate retry state.

The artifact toolbar shows waiting, saving, saved, failed, or paused feedback derived from the editing session. A successful reply for an older draft cannot mark newer input as saved. With autosave disabled, dirty content is labelled unsaved. Save failures retain their retry/discard actions.

`refresh()` checks the disk baseline without saving or discarding the draft. An unchanged dirty baseline preserves the editor; differing disk bytes expose a conflict. Read failure rejects the explicit refresh without creating or clearing a save failure. Failed initial acquisitions can be retried through the hook. The toolbar disables checking during a save; replacing a draft remains an explicit reload choice.

## Closing and recovery

Notes switches without waiting for disk writes or discarding its draft; detachment triggers the existing session save. Navigation during input-method composition is ignored until composition ends. The agent artifact pane also switches files, sessions and workspaces immediately, except that with its autosave setting off, switching away from or closing a file with unsaved edits first asks whether to discard them; its retained session saves after detachment without holding a navigation callback. Returning to the original session and file in edit mode restores a failed draft. Closing a file view releases its attachment and attempts to flush accepted edits while the renderer remains alive. Window composition mounts the recovery surface inside tab navigation and supplies the optional Notes reopen action; the shared surface does not own Notes selection or routing. The session provider remains window-owned. It displays detached failures and conflicts, not ordinary pending saves. It offers copy, retry for non-conflicted writable files, and confirmed discard; Notes drafts with a surviving target can be reopened in the same window for editing or conflict resolution. Unsaved drafts from retired sessions offer copy and confirmed discard by session ID. A new file at the same locator opens independently. Clean settled sessions release Main leases after their attachments leave. Main also releases leases when their owner window is destroyed or the service stops, settling accepted operations.

Window close, application quit, relaunch, renderer reload, and pool reset retain their existing lifecycle behavior; they have no file-edit preparation barrier. Main cleanup cannot save edits that never reached it, and renderer reload does not itself guarantee disposal of the previous document's leases. In-memory drafts are not guaranteed to survive these operations. Retention is not a crash-recovery journal or collaboration history.

## Verification boundaries

Service tests cover real filesystem hashes, symlink traversal and retargeting, independent lease contention, rename ordering, and metadata recovery. Renderer tests cover independent owner drafts and conflicts, switching, stale callbacks, pinned flush targets, undo during save, retention, replacement, mutation barriers that skip parked sessions, and composition veto. Electron acceptance and broader CI remain separate from these contracts; local filesystem tests do not establish network filesystem guarantees.
