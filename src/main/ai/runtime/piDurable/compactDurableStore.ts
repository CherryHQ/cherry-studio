import { lstatSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import type { ConversationId, ConversationRecord, EntryId, Storage } from '@earendil-works/pi-durable'
import { CURRENT_SQLITE_SCHEMA_VERSION } from '@earendil-works/pi-durable/storage/sqlite'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'

import { application } from '@application'
import { readDurableWork, readFollowupProjections } from '@cherrystudio/agent-runtime-pi-durable'
import type { AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import type {
  DurableStoreRetentionContext,
  DurableStoreRetentionSnapshot
} from '@data/services/AgentSessionContextService'
import { RuntimeForkAnchorSchema } from '@data/services/agentSessionForkContract'
import { matchesDurableContext, openDurableStorage } from '@main/ai/agentSession/durableNativeContext'

import { DurableForkCheckpointSchema } from './forkCheckpoint'

const DEFAULT_BUSY_TIMEOUT_MS = 5000

async function settled(storage: Storage) {
  const work = await readDurableWork(storage)
  return !work.roots.size && !work.needsInventory && !(await readFollowupProjections(storage)).length
}

function checkpoint(value: unknown) {
  const anchor = RuntimeForkAnchorSchema.safeParse(value)
  return DurableForkCheckpointSchema.safeParse(anchor.success ? anchor.data.checkpoint : value).data
}

function inputBound(db: DatabaseSync, claim: DurableStoreRetentionContext, bound: number) {
  const id = Number(claim.nativeThreadId)
  const fields =
    "SELECT id,json_extract(record,'$.entry') AS entry,json_extract(record,'$.answer') AS answer FROM submissions WHERE conversation_id=? AND "
  const byRequest = db.prepare(fields + 'request_id=?')
  const byId = db.prepare(fields + 'id=?')
  for (const input of claim.survivingInputs) {
    if (input.locallyHandled) continue
    const sub =
      byRequest.get(id, JSON.stringify(input.messageId)) ??
      (input.nativeInputId &&
      /^[1-9]\d*$/.test(input.nativeInputId) &&
      Number.isSafeInteger(Number(input.nativeInputId))
        ? byId.get(id, Number(input.nativeInputId))
        : undefined)
    if (!sub) return Infinity
    for (const value of [sub.id, sub.entry, sub.answer]) {
      if (value === null) continue
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return Infinity
      bound = Math.max(bound, value)
    }
  }
  return bound
}

function retention(db: DatabaseSync, snapshot: DurableStoreRetentionSnapshot) {
  const records = new Map<number, ConversationRecord>()
  for (const row of db.prepare('SELECT id,record FROM conversations').iterate()) {
    const record: ConversationRecord = JSON.parse(String(row.record))
    if (record.id !== row.id) return
    records.set(record.id, record)
  }
  const claimed = new Set(snapshot.contexts.map((c) => Number(c.nativeThreadId)))
  const bounds = new Map<number, number>()
  const queue = new Set<number>()
  function keep(id: number, bound: number) {
    if (bound > (bounds.get(id) ?? -1)) {
      bounds.set(id, bound)
      queue.add(id)
    }
  }
  const visiting = new Set<number>()
  const checked = new Set<number>()
  function valid(id: number): boolean {
    if (checked.has(id)) return true
    const record = records.get(id)
    if (!record || visiting.has(id)) return false
    visiting.add(id)
    if (
      record.parent &&
      (!Number.isSafeInteger(record.parent.at) || record.parent.at <= 0 || !valid(record.parent.conversationId))
    )
      return false
    if (record.owner && !valid(record.owner.conversationId)) return false
    visiting.delete(id)
    checked.add(id)
    return true
  }
  const replaced = new Map<string, Set<number>>()
  for (const claim of snapshot.contexts) {
    const id = Number(claim.nativeThreadId)
    if (!valid(id)) return
    if (claim.parentContextId !== null) continue
    const ancestors = replaced.get(claim.sessionId) ?? new Set<number>()
    let parent = records.get(id)?.parent
    while (parent) {
      ancestors.add(parent.conversationId)
      parent = records.get(parent.conversationId)?.parent
    }
    replaced.set(claim.sessionId, ancestors)
  }

  const entry = db.prepare('SELECT conversation_id FROM entries WHERE id=?')
  function visible(id: number, at: number) {
    const owner = entry.get(at)?.conversation_id
    while (owner !== id) {
      const parent = records.get(id)?.parent
      if (!parent || parent.at < at) return false
      id = parent.conversationId
    }
    return true
  }
  for (const claim of snapshot.contexts) {
    const id = Number(claim.nativeThreadId)
    let bound =
      claim.status === 'active' &&
      claim.parentContextId === null &&
      !claim.sessionDeleted &&
      !claim.isSelectableHead &&
      replaced.get(claim.sessionId)?.has(id) &&
      claim.checkpoints.length
        ? -1
        : Infinity
    for (const row of claim.checkpoints) {
      const cp = checkpoint(row.checkpoint)
      if (!cp || cp.backendId !== snapshot.durableStoreId) {
        bound = Infinity
        continue
      }
      const target = Number(cp.conversationId)
      const at = Number(cp.entryId)
      if (!valid(target)) return
      if (target !== id || !visible(id, at)) {
        bound = Infinity
        keep(target, at)
      } else bound = Math.max(bound, at)
    }
    keep(id, Number.isFinite(bound) ? inputBound(db, claim, bound) : Infinity)
  }

  const owners = new Set<number>()
  const ownerTask = db.prepare(
    "SELECT json_extract(record,'$.input.kind') AS kind,json_extract(record,'$.input.assistant') AS assistant FROM tasks WHERE id=? AND conversation_id=?"
  )
  // Raising a bound can expose another child or widen a shared ancestor.
  for (const id of queue) {
    queue.delete(id)
    if (!valid(id)) return
    const { parent, owner } = records.get(id)!
    const bound = bounds.get(id)!
    if (parent) keep(parent.conversationId, Math.min(bound, parent.at))
    for (const child of records.values()) {
      if (child.owner?.conversationId === id && child.owner.taskId <= bound) keep(child.id, Infinity)
    }
    if (owner) {
      const task = ownerTask.get(owner.taskId, owner.conversationId)
      if (!task) return
      owners.add(owner.conversationId)
      keep(
        owner.conversationId,
        task.kind === 'model' &&
          typeof task.assistant === 'number' &&
          Number.isSafeInteger(task.assistant) &&
          task.assistant > 0
          ? Math.max(owner.taskId, task.assistant)
          : Infinity
      )
    }
  }

  const bypass = new Set<number>()
  const contributes = db.prepare('SELECT 1 FROM entries WHERE conversation_id=? AND id<=? LIMIT 1')
  for (const [id, bound] of bounds) {
    if (!claimed.has(id) && !owners.has(id) && records.get(id)?.parent && !contributes.get(id, bound)) bypass.add(id)
  }
  const changes = new Map<number, string>()
  for (const id of bypass) bounds.delete(id)
  for (const id of bounds.keys()) {
    const record = records.get(id)!
    let parent = record.parent
    if (!parent || !bypass.has(parent.conversationId)) continue
    let at = Number(parent.at)
    while (bypass.has(parent.conversationId)) {
      parent = records.get(parent.conversationId)!.parent!
      at = Math.min(at, parent.at)
    }
    if ((bounds.get(parent.conversationId) ?? -1) < at) return
    changes.set(id, JSON.stringify({ ...record, parent: { conversationId: parent.conversationId, at } }))
  }
  return { bounds, changes }
}

type Plan = NonNullable<ReturnType<typeof retention>>
const submissionFilter = `k.max_entry IS NULL OR (s.id<=k.max_entry
  AND coalesce(json_extract(s.record,'$.entry'),0)<=k.max_entry
  AND coalesce(json_extract(s.record,'$.answer'),0)<=k.max_entry)`

function filters(db: DatabaseSync, plan: Plan, source: 'main' | 'src') {
  db.exec(
    'CREATE TEMP TABLE keep_conv(id INTEGER PRIMARY KEY,max_entry INTEGER,replacement TEXT); CREATE TEMP TABLE keep_task(id INTEGER PRIMARY KEY)'
  )
  const insert = db.prepare('INSERT INTO keep_conv VALUES(?,?,?)')
  for (const [id, bound] of plan.bounds)
    insert.run(id, Number.isFinite(bound) ? bound : null, plan.changes.get(id) ?? null)
  // Owner task IDs are included by construction in the owning conversation's bound.
  db.exec(`WITH RECURSIVE required(id) AS (
    SELECT t.id FROM ${source}.tasks t JOIN keep_conv k ON t.conversation_id=k.id WHERE k.max_entry IS NULL OR t.id<=k.max_entry
    UNION SELECT json_extract(e.record,'$.byTaskId') FROM ${source}.entries e JOIN keep_conv k ON e.conversation_id=k.id
      WHERE k.max_entry IS NOT NULL AND e.id<=k.max_entry
    UNION SELECT json_extract(t.record,'$.owner') FROM ${source}.tasks t JOIN required r ON r.id=t.id
  ) INSERT INTO keep_task SELECT id FROM required WHERE id IS NOT NULL`)
}

function wouldDrop(db: DatabaseSync, plan: Plan) {
  if (db.prepare('SELECT count(*) AS n FROM conversations').get()?.n !== plan.bounds.size) return true
  if (![...plan.bounds.values()].some(Number.isFinite)) return false
  filters(db, plan, 'main')
  return !!db
    .prepare(`SELECT 1 FROM entries e JOIN keep_conv k ON e.conversation_id=k.id WHERE e.id>k.max_entry
    UNION ALL SELECT 1 FROM tasks WHERE id NOT IN (SELECT id FROM keep_task)
    UNION ALL SELECT 1 FROM submissions s JOIN keep_conv k ON s.conversation_id=k.id WHERE NOT (${submissionFilter}) LIMIT 1`)
    .get()
}

async function copy(source: string, destination: string, plan: Plan) {
  const storage = await openNodeSqliteStorage(destination)
  await storage.close(ctx)
  const db = new DatabaseSync(destination, { timeout: DEFAULT_BUSY_TIMEOUT_MS })
  try {
    db.prepare('ATTACH DATABASE ? AS src').run(pathToFileURL(source).href + '?mode=ro')
    filters(db, plan, 'src')
    db.exec(`BEGIN IMMEDIATE;
      UPDATE main.durable_metadata SET (next_id,next_seq)=(SELECT next_id,next_seq FROM src.durable_metadata WHERE singleton=1) WHERE singleton=1;
      INSERT INTO main.conversations SELECT c.id,c.owner_conversation_id,c.owner_task_id,coalesce(k.replacement,c.record)
        FROM src.conversations c JOIN keep_conv k USING(id);
      INSERT INTO main.entries SELECT e.* FROM src.entries e JOIN keep_conv k ON e.conversation_id=k.id
        WHERE k.max_entry IS NULL OR e.id<=k.max_entry;
      INSERT INTO main.tasks SELECT t.* FROM src.tasks t JOIN keep_task USING(id);
      INSERT INTO main.submissions SELECT s.* FROM src.submissions s JOIN keep_conv k ON s.conversation_id=k.id WHERE ${submissionFilter};
      INSERT INTO main.documents SELECT * FROM src.documents WHERE scope_kind='session'
        OR (scope_kind='conversation' AND owner_id IN (SELECT id FROM keep_conv))
        OR (scope_kind='task' AND owner_id IN (SELECT id FROM main.tasks));
      INSERT INTO main.document_revisions SELECT * FROM src.document_revisions WHERE document_id IN (SELECT id FROM main.documents);
      INSERT INTO main.record_ids SELECT id,'conversation' FROM main.conversations
        UNION ALL SELECT id,'entry' FROM main.entries UNION ALL SELECT id,'task' FROM main.tasks
        UNION ALL SELECT id,'submission' FROM main.submissions UNION ALL SELECT id,'document' FROM main.documents;
      COMMIT;
      DETACH DATABASE src;
      PRAGMA wal_checkpoint(TRUNCATE);`)
  } finally {
    db.close()
  }
}

export type CompactDurableStoreResult = 'compacted' | 'unchanged' | 'deferred'

export async function compactDurableStoreFile(
  store: AgentDurableStoreRow,
  snapshot: DurableStoreRetentionSnapshot,
  destinationFileName: string
): Promise<CompactDurableStoreResult> {
  if (
    CURRENT_SQLITE_SCHEMA_VERSION !== 2 ||
    !snapshot.contexts.length ||
    snapshot.durableStoreId !== store.id ||
    snapshot.contexts.some(
      (c) =>
        !c.nativeThreadId || !/^([1-9]\d*)$/.test(c.nativeThreadId) || !Number.isSafeInteger(Number(c.nativeThreadId))
    )
  )
    return 'deferred'
  const source = application.getPath('feature.agents.durable.stores', store.fileName)
  const db = new DatabaseSync(source, { readOnly: true })
  let plan
  try {
    if (db.prepare('SELECT version FROM durable_schema WHERE singleton=1').get()?.version !== 2) return 'deferred'
    const storage = await openDurableStorage(store, 'ro')
    try {
      if (!(await settled(storage))) return 'deferred'
      for (const claim of snapshot.contexts) {
        if (!(await matchesDurableContext(storage, Number(claim.nativeThreadId) as ConversationId, claim.id, ctx)))
          return 'deferred'
      }
    } finally {
      await storage.close(ctx)
    }
    plan = retention(db, snapshot)
    if (!plan) return 'deferred'
    if (!wouldDrop(db, plan)) return 'unchanged'
  } finally {
    db.close()
  }
  const destination = application.getPath('feature.agents.durable.stores', destinationFileName)
  const hasSidecars = () =>
    ['-wal', '-shm', '-journal'].some((suffix) => lstatSync(destination + suffix, { throwIfNoEntry: false }))
  await copy(source, destination, plan)
  if (hasSidecars()) return 'deferred'
  const storage = await openDurableStorage({ ...store, fileName: destinationFileName }, 'rw')
  try {
    for (const claim of snapshot.contexts) {
      const id = Number(claim.nativeThreadId) as ConversationId
      if (!(await storage.conversation(id, ctx)) || !(await matchesDurableContext(storage, id, claim.id, ctx)))
        return 'deferred'
      for (const row of claim.checkpoints) {
        const cp = checkpoint(row.checkpoint)
        if (
          cp &&
          cp.backendId === store.id &&
          !(await storage.entry(Number(cp.conversationId) as ConversationId, Number(cp.entryId) as EntryId, ctx))
        )
          return 'deferred'
      }
    }
    if (!(await settled(storage))) return 'deferred'
  } finally {
    await storage.close(ctx)
  }
  return hasSidecars() ? 'deferred' : 'compacted'
}
