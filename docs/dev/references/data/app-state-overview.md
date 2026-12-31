---
description: app_state SQLite table for durable owner-private completion and reconciliation markers
sources:
  - src/main/data/vault/VaultService.ts
  - src/main/data/db/schemas/appState.ts
  - src/main/data/services/importedSessionHistory.ts
  - src/main/data/db/seeding/SeedRunner.ts
  - src/main/data/migration/migrationStatus.ts
  - src/main/services/file/tasks/contentMetadataGeneration.ts
---

# App State System Overview

`app_state` is a SQLite-backed key-value table holding durable internal markers:
the app's record of one-time work or reconciliation generations it has already
applied. Losing a value does not directly delete user data, but may repeat an
expensive migration, seed, or metadata reconciliation.

The `conversation-import` namespace is a bounded exception: it holds necessary import identity, message source order, and retryable native-history initialization state. It is not a cache and must survive database backup and restore.

## When to Use

For ordinary markers, write to `app_state` only when **all three** hold:

| Question                                                      | Required answer |
| ------------------------------------------------------------- | --------------- |
| Is this internal app/module state, not a user-facing setting? | Yes             |
| Must it survive restarts?                                     | Yes             |
| Would losing it repeat completed setup or reconciliation work? | Yes           |

The vault requires a durable identity check. Keep `vault:meta` with the local encrypted rows. A portable backup omits the device identity.

Otherwise use another system:

| Data                                       | System            |
| ------------------------------------------ | ----------------- |
| User-facing setting                        | PreferenceService |
| Regenerable / silently rebuildable         | CacheService      |
| Business data from user activity           | DataApiService    |
| Process-level flag needed before lifecycle | BootConfigService |

## Schema

`src/main/data/db/schemas/appState.ts`:

| Column                    | Type           | Notes                                    |
| ------------------------- | -------------- | ---------------------------------------- |
| `key`                     | text, PK       | `<scope>:<name>` (see Key Naming)        |
| `value`                   | text (JSON)    | shape owned by the consumer              |
| `description`             | text, optional | human-readable note on the key's purpose |
| `createdAt` / `updatedAt` | timestamps     | `updatedAt` doubles as applied-at        |

## Rules

### Access

There is no shared service. Each owner reads and writes its own key through the
database handle already available to that owner. Migration receives its
dedicated migration DB; seeding uses the boot database; file metadata
reconciliation uses `DbService`. Sharing the table does not make keys a
cross-domain API.

### Ownership

- Every key has exactly **one owner module**. Only the owner reads and writes it.
- The owner defines the value type and casts on read. There is no shared value-shape registry.
- **No cross-domain reads.** A module must not read another module's key. If information must cross a domain boundary, the owner exposes it through its own interface (method / event / IPC) — never via a shared `app_state` read.

### Key Naming

- Format: `<scope>:<name>`, where `scope` identifies the owner module (reuse its `loggerService` context or service name).
- The scope prefix confines any naming collision to within a single owner.

### Disposability

- Only the private backup copy drops `vault:meta` after it resolves the references. If it is missing while slots, secrets or references remain, keep the vault locked.

- Except for the import namespace and vault metadata, keys are disposable: an owner may drop a key or switch to a new one at will. Orphaned rows in old installs are harmless — no reader means dead data.
- **Exception:** a key recording an irreversible "done" event (e.g. a completed migration) must not be silently renamed once shipped. Existing installs would lose the "done" fact and re-run the flow. Keep the key, or read the old key as a fallback during the rename.

- **Import exception:** `importedSessionHistory.ts` owns `conversation-import:session:<sessionId>` and `conversation-import:message:<sessionId>:<messageId>`. Services use its typed methods and SQL projections. Archive/restore retains these records. Message deletion and tail replacement remove matching records in the data transaction; session purge removes all owned records. Forks copy message provenance without inheriting the source identity. Full and simplified database backups retain these records.

## Key Registry

Every key currently in `app_state`. Add a row when introducing a key.

| Key                   | Owner            | Value shape             | Notes                                                                                                                                                                                                       |
| --------------------- | ---------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vault:meta` | `VaultService` | `{ version: 1, vmkFingerprint: string, migrationV1CompletedAt: number or null }` | Verify the local key and track migration. Restore creates a new local identity. |
| `seed:<name>`         | `SeedRunner`     | `{ version: string }`   | Seeding journal, one row per seeder. See [Database Seeding Guide](./database-seeding-guide.md).                                                                                                              |
| `seedRunner:bootstrapCompleted` | `SeedRunner` | `{ completedAt: number }` | Bootstrap-window marker — set after the first fully-successful seeding pass; `bootstrap-only` seeders never run once present. Done-event key (see Disposability exception): never rename once shipped. |
| `fileManager:contentMetadataGeneration` | `FileManager` | `{ version: number }` | Trust generation for internal-file `size` / `contentHash`; a version change atomically invalidates old hashes before background reconciliation. |
| `migration_v2_status` | `migrationStatus.ts` (read-only) | historical conversion status  | **Grandfathered exception.** Bare key predating the `<scope>:` convention. Do not rename and do not model new keys on it. |
| `agent-runtime-migration:<sessionId>` | `retiredAgentRuntimeMigration` | `{ sessionId: string, resumeToken: string }` | Historical DSH-to-Pi migration queue key; cleared on startup by `RetiredAgentRuntimeSeeder`. |
| `conversation-import:session:<sessionId>` | `importedSessionHistory` | `{ version: 1, metadata: { source, originalSessionId }, initialization?: { nativeSessionId, status, messageCount } }` | Required import identity and retry state; never disposable. |
| `conversation-import:message:<sessionId>:<messageId>` | `importedSessionHistory` | `{ source, sourceOrder, isSetup?: true }` | Backup-retained message provenance. The optional flag identifies source-generated setup, including user-role setup. The transcript keeps historical tool activity visible. Database reads use the existing primary key. |
| `agentSession:toolMediaBackfill` | `ai/agentSession` (`toolMediaBackfillJobHandler`) | `{ version: number, scanCursor?: string \| null, pendingFailures?: Array<{ messageId: string, sessionId: string, attempts: number }> }` | One-shot startup backfill that externalizes legacy inline tool media to `*_ref`. A present `scanCursor` resumes an interrupted scan; `pendingFailures` retries only failed messages (bounded attempts); bare `{ version: 1 }` records completion. |
| `newUserGuide:progress` | `newUserGuideProgress.ts` | `{ version: 1, phase: 'pending' \| 'talking' \| 'working' \| 'ended', step: number, sessionId: string, menu, task?, promisedNoContents: boolean, isTaskSent: boolean, hasSent?: boolean, fileTasksCalls?: string[], fileTasksRequests?: string[], mayHaveMovedFiles?: boolean, reported?: string[] }` | The one new-user guide of this installation. Written when onboarding ends with a Cherry Cloud sign-in; its presence keeps the guide from starting again, and `CS_NEW_USER_GUIDE=0` keeps it from starting, and from going on before its first send. `new_user_guide` of the public community configuration can do the same for every installation, for example `{ "enabled": false }` or `{ "tasks": { "tidy": false } }`; only an explicit `false` turns something off, and without an answer everything stays on. A task that was picked and not sent is dropped when either of them turned it off. The tool gate adds the IDs of the calls that ran as the script of the file tasks; only their results count. `fileTasksRequests` names the request files that the conversation wrote for the script, which it may read and write again without a question. The tool gate reads through `isPromisedNoContents` whether file contents need a question. `hasSent` marks that a message of the user was accepted, so no later one counts as the first. `reported` keeps each usage event of the guide from being sent twice. |

`seed:cherryAssistant` is also a done-event key. From version 2 it proves that the library received Cherry Assistant, so a deleted one is not seeded again.

## Related Source Code

| File                                                  | Purpose                       |
| ----------------------------------------------------- | ----------------------------- |
| `src/main/data/vault/VaultService.ts` | Owner of `vault:meta` |
| `src/main/data/db/schemas/appState.ts`                | Table schema                  |
| `src/main/data/db/seeding/SeedRunner.ts`              | `seed:*` owner                |
| `src/main/data/migration/migrationStatus.ts`  | `migration_v2_status` owner   |
| `src/main/ai/agentSession/tasks/toolMediaBackfillJobHandler.ts` | `agentSession:toolMediaBackfill` owner |
| `src/main/data/services/newUserGuideProgress.ts` | `newUserGuide:progress` owner |

## Related Documentation

- [Database Seeding Guide](./database-seeding-guide.md) — `seed:*` journal usage
- [Data System Reference](./README.md) — choosing among data systems
