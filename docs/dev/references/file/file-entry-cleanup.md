---
description: Scan-based cleanup of unreferenced file entries using the per-entry cleanup policy
sources:
  - src/main/services/file/internal/entryCleanup.ts
  - src/main/data/services/FileEntryService.ts
  - src/main/data/services/FileRefService.ts
  - src/main/data/services/MessageService.ts
  - src/main/data/services/AgentSessionMessageService.ts
  - src/main/ai/tools/painting.ts
  - src/main/ai/mcp/servers/cherryBuiltinTools.ts
  - src/main/ai/runtime/claudeCode/ClaudeMessageMetadata.ts
  - src/main/data/db/schemas/file.ts
  - src/main/data/db/schemas/fileRelations.ts
---

# File Entry Cleanup

File-entry cleanup reclaims entries whose owning business references have disappeared. It is a
silent, scan-based FileManager task: there is no cleanup queue, SQL trigger, pin toggle, or
renderer action.

This pass is distinct from the filesystem orphan sweep. Entry cleanup starts from rows whose
`cleanupPolicy` allows deletion; the filesystem sweep starts from blobs that no longer have a row.

## 1. Problem

Deleting a business row cascades its association rows, but intentionally does not run filesystem
work inside that transaction. Without a later pass, the `file_entry` row and an internal blob would
remain indefinitely. A create-then-reference workflow can also fail before its first association is
written, producing the same zero-ref state without any delete event.

## 2. Ownership

FileManager owns cleanup because it already owns entry deletion, cache invalidation, and internal
blob removal. Candidate state is derived from the database on every pass; there is no persistent
queue or retry bookkeeping for business services to maintain.

## 3. Safety Boundary

Zero refs alone never authorize deletion. The row must carry automatic cleanup intent, pass the
creation-time grace window, and still have zero registered persistent refs inside the deleting
transaction. Automatic internal entries retained by an active Main-process consumer are also
excluded. Dangling state is not consulted, and a pending restore blocks the pass entirely.

## 4. Business Intent: `cleanupPolicy`

### 4.1 Assignment at Creation

Every entry creation surface requires one of two policies:

| Policy | Zero persistent references |
|---|---|
| `manual` | Preserve the entry until an explicit caller/user deletion |
| `delete_when_unreferenced` | Eligible after the grace window |

The database defaults to `manual` as a safe fallback, but TypeScript creation schemas require an
explicit policy. Business-owned copies and generated/transient artifacts generally use
`delete_when_unreferenced`; user-library imports and other independently retained files use
`manual`. The caller that understands the ownership outcome chooses the policy.

Direct AI SDK `generate_image` outputs use `delete_when_unreferenced`; `chat_message_file_ref`
rows with role `generated` hold them while their message exists. The MCP bridge uses `manual`
until every caller preserves ownership across nested execution, including Pi codemode. Claude
structured image IDs are projected into `agent_session_message_file_ref` rows when available,
but a missing agent ref must not make an MCP-generated original eligible for automatic cleanup.

### 4.2 Policy Transitions

`ensureExternalEntry` may upgrade a reused entry from `delete_when_unreferenced` to `manual` when
the new caller wants to retain it. It never implicitly downgrades `manual` to automatic cleanup.
The repository enforces the same upgrade-only rule for normal updates.

Both origins support both policies. Reclaiming an external entry deletes only Cherry's DB row and
cache index; it never deletes the user's file.

### 4.3 Renderer Visibility

`cleanupPolicy` remains part of the `FileEntry` data shape, but the Files page exposes no cleanup
toggle, pending badge, or drain action. Retention is assigned by the creation flow and applied by
the background task.

### 4.4 Temporary Runtime Retention

`FileManager.retainTemporaryEntry(id)` returns an independently disposable runtime reference for an
automatic internal entry. Background cleanup preserves the entry until every reference is released;
disposing twice is harmless. Service stop clears all references, and a later disposal of an old
reference cannot release a new consumer's reference. Explicit deletion still removes the entry.

Consumers that require confirmed removal of sensitive temporary content use
`FileManager.deleteRetainedTemporaryEntry(id)`. The operation accepts only a currently retained
automatic internal entry, removes its physical blob before deleting the row, and leaves both the
row and runtime reference available for retry when unlink fails. The general `permanentDelete`
contract remains DB-first and best-effort for existing callers.

This capability protects temporary inputs and outputs while Main-process consumers are using them,
including retry and playback sessions that outlast the grace window. It changes neither the row's
policy nor its timestamps and creates no persistent reference. A crash therefore leaves an ordinary
automatic entry for a later pass to reclaim. A feature-owned timer cannot serialize retention with
FileManager's deleting transaction; choosing `manual` instead would leave crashed sessions retained
indefinitely, while updating `createdAt` would persist runtime state and still race cleanup.

## 5. Cleanup Pass

### 5.1 Candidate Query

`FileEntryService.findCleanupCandidates()` selects at most 100 rows that:

- have `cleanupPolicy = 'delete_when_unreferenced'`;
- were created more than one hour ago;
- have no row in any persistent reference table registered by
  `persistentFileRefTablesBySourceType`;
- are absent from the runtime retention IDs supplied by FileManager.

The anti-join conditions are generated from that registry rather than hand-maintained. This makes
registration of a new reference source part of the same source of truth used by reference counts
and cleanup. Candidates are ordered by `createdAt`. Runtime IDs are excluded in SQL before `LIMIT`,
so a batch of older retained entries cannot starve later orphan entries.

`deletedAt` is not a filter: an unreferenced auto-policy internal entry remains eligible even if it
was moved to trash. A manual entry is never a candidate, whether present, missing, active, or
trashed.

The query is equivalent to:

```sql
SELECT file_entry.*
FROM file_entry
WHERE cleanup_policy = 'delete_when_unreferenced'
  AND created_at < :now_minus_one_hour
  AND NOT EXISTS (:one anti-join per registered persistent ref table)
  AND id NOT IN (:retained_entry_ids) -- omitted when no entries are retained
ORDER BY created_at
LIMIT 100;
```

The current registry includes chat messages, agent-session messages, paintings, jobs, translation
history, provider logos, mini-app logos, assistant avatars, and agent avatars. Do not copy that list into query code; extend
`persistentFileRefTablesBySourceType` and its exhaustive consumers instead.

### 5.2 Grace Window

The one-hour `createdAt` grace protects create-then-reference workflows and abandoned creations.
It is not a lease and is not extended by reads or metadata updates.

Discovery is only a hint. Each candidate is rechecked inside its own synchronous
`DbService.withWriteTx` callback:

1. re-read the entry;
2. stop if it vanished or is now `manual`;
3. recheck the live runtime reference map and count persistent refs inside the transaction;
4. stop if either kind of reference appeared;
5. delete the row.

The shared write transaction serializes the ref-count check and deletion. After commit,
Each candidate takes its entry content lock and then the shared path mutation mutex before the
synchronous database transaction and filesystem cleanup. This serializes cleanup against accepted
content writes without awaiting inside a database transaction. Editing leases retain automatic
internal entries while open.

`cleanupDeletedEntry()` invalidates caches and best-effort removes an internal blob. An unlink
failure does not restore the row; the later filesystem orphan sweep can reclaim the leftover blob.

### 5.3 No Volume Abort

Entry cleanup has no candidate-count or byte-fraction safety abort. Large legitimate business
deletions also produce large candidate sets, and the pass already requires explicit auto policy,
the grace window, registry-driven ref absence, and an in-transaction recheck.

The filesystem orphan sweep retains count/byte proportion thresholds by default. Cache Cleanup
explicitly bypasses those thresholds for preview and execution while retaining the five-minute
freshness gate, ownership rechecks, intake protection, and pending-restore guards.

### 5.4 Per-Candidate Protocol

- deleted row -> `deleted`, followed by cache/blob cleanup;
- persistent or runtime refs appeared -> `skippedRefsReappeared`;
- row vanished or became manual -> `gonePinned`;
- candidate processing threw -> `failed`, with the row retried by a future scan.

The pass is idempotent because it stores no queue or retry state; every run derives work from the
current database.

### 5.5 Triggering

FileManager starts one ungated pass during initialization. It also registers a 30-minute interval;
an interval pass runs when the system has been idle for at least 60 seconds or no pass has completed
for two hours. `runSweep()` invokes cleanup before its DB/file orphan reports, but that method
is main-only and has no renderer caller. Source services do not schedule the pass after deleting refs.

`hasPendingRestore()` is checked before discovery. A staged restore can have blobs on disk that are
not yet referenced by the live DB, so cleanup reports `skipped` and examines nothing.

### 5.6 Failure Handling and Observability

Every pass logs one structured `file-entry-cleanup` record with:

- `outcome`: `completed`, `skipped`, or `failed`;
- this batch's `candidates` count (there is no separate backlog count);
- `deleted`, `skippedRefsReappeared`, `gonePinned`, `failed`, and `unlinkFailures`;
- duration and, for a pass-level failure, the fixed `file_entry_cleanup_failed` category and errno code.

Per-candidate failures are logged and do not stop later candidates. A saturated
`candidates === 100` result is the available backlog signal.
Failure diagnostics contain entry IDs where available and errno codes, never physical paths or raw
errors that can include private file content or database parameters.

## 6. Race and Failure Behavior

| Scenario | Result |
|---|---|
| A ref exists during discovery | Anti-join excludes the entry |
| A ref is inserted after discovery | Transactional recheck preserves the entry |
| A runtime reference exists during discovery | SQL exclusion preserves it without consuming the batch limit |
| A runtime reference is acquired after discovery | Live in-transaction recheck preserves the entry |
| The final runtime reference is released or FileManager stops | Entry becomes eligible for a later pass |
| Explicit deletion targets a retained entry | Explicit deletion still applies |
| Policy is upgraded after discovery | Transactional re-read preserves the entry |
| Process exits after row deletion, before unlink | Blob is an FS orphan and can be swept later |
| Internal unlink fails | Row stays deleted; failure is counted/logged |
| External entry is reclaimed | Row/cache only; user-owned path is untouched |
| Pass crashes | No queue recovery is needed; the next pass re-derives candidates |

## 7. Migration and Extension

### 7.1 Adding a New Persistent File Reference Source

Follow [File Module Architecture §5.2](./architecture.md#52-adding-a-new-reference-source): add
the source-owned FK table, source type, registry entry, exhaustive `FileRefService` mappings, and
tests. The cleanup anti-join then includes the source automatically.

Assistant images use a roleless `assistant_avatar_file_ref` owner slot. Frozen message
snapshots store only `avatarFileId`, with an `author_avatar` chat-message ref keeping
the image alive independently of its assistant. Replacing or resetting the owner slot
never deletes the old file directly. Soft deletion retains the slot; permanent owner
deletion cascades it. Temporary topics retain captured avatar entries before dispatch
yields, release them on deletion, and hand them off to persistent message refs only
after promotion commits. Failed promotion keeps the runtime retention for retry.

Agent images use a roleless `agent_avatar_file_ref` owner slot. Agent-session message
snapshots store `avatarFileId`, and an `author_avatar` ref in
`agent_session_message_file_ref` preserves the historical image after the agent avatar
is replaced or reset. Owner deletion releases the slot without removing files still
referenced by messages.

### 7.2 Migration Classification

The v2 file migrator keeps zero-ref legacy entries `manual` and marks entries with migrated
persistent refs `delete_when_unreferenced`. This avoids interpreting every historical zero-ref file
as disposable on the first cleanup pass.

## 8. Verification Map

| Concern | Tests |
|---|---|
| Candidate query and registry coverage | `src/main/data/services/__tests__/FileEntryService.test.ts` |
| Per-candidate transaction and outcomes | `src/main/services/file/internal/__tests__/entryCleanup.test.ts` |
| Runtime retention, fair batches, and release lifecycle | `src/main/services/file/__tests__/FileManager.retention.test.ts` |
| Init/idle interval and file-sweep interaction | `src/main/services/file/__tests__/FileManager.entryCleanup.test.ts` |
| End-to-end entry/blob behavior | `src/main/services/file/__tests__/FileManager.integration.test.ts` |
