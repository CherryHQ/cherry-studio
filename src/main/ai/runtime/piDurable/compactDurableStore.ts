import { lstatSync } from 'node:fs'

import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import type { ConversationId, EntryId, Storage } from '@earendil-works/pi-durable'
import {
  analyzeSqliteStoreRetention,
  copyRetainedSqliteStore,
  type SqliteStoreRetentionCheckpoint,
  type SqliteStoreRetentionRequest
} from '@earendil-works/pi-durable/storage/sqlite/node'

import { application } from '@application'
import { readDurableWork, readFollowupProjections } from '@cherrystudio/agent-runtime-pi-durable'
import type { AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import type { DurableStoreRetentionSnapshot } from '@data/services/AgentSessionContextService'
import { RuntimeForkAnchorSchema } from '@data/services/agentSessionForkContract'
import { matchesDurableContext, openDurableStorage } from '@main/ai/agentSession/durableNativeContext'

import { DurableForkCheckpointSchema } from './forkCheckpoint'

async function settled(storage: Storage) {
  const work = await readDurableWork(storage)
  return !work.roots.size && !work.needsInventory && !(await readFollowupProjections(storage)).length
}

function checkpoint(value: unknown) {
  const anchor = RuntimeForkAnchorSchema.safeParse(value)
  return DurableForkCheckpointSchema.safeParse(anchor.success ? anchor.data.checkpoint : value).data
}

/**
 * @quirk pi-durable-schema-v2-compaction-patch: Rebuilds settled SQLite stores via local patch behind table/column fingerprint
 * @why @earendil-works/pi-durable lacks a native prune API and in-place truncation risks shared fork/child history
 * @revisit Upstream @earendil-works/pi-durable ships a native store prune/compaction API
 */
function retentionRequest(storeId: string, snapshot: DurableStoreRetentionSnapshot): SqliteStoreRetentionRequest {
  return {
    contexts: snapshot.contexts.map((claim) => {
      const checkpoints: SqliteStoreRetentionCheckpoint[] = []
      let retainWhole = false
      for (const row of claim.checkpoints) {
        const cp = checkpoint(row.checkpoint)
        if (!cp || cp.backendId !== storeId) {
          retainWhole = true
          continue
        }
        checkpoints.push({ conversationId: Number(cp.conversationId), entryId: Number(cp.entryId) })
      }
      return {
        conversationId: Number(claim.nativeThreadId),
        sessionKey: claim.sessionId,
        deleted: claim.sessionDeleted,
        hasParentContext: claim.parentContextId !== null,
        active: claim.status === 'active',
        selectableHead: claim.isSelectableHead,
        retainWhole,
        checkpoints,
        survivingInputs: claim.survivingInputs.map((input) => ({
          messageId: input.messageId,
          nativeInputId: input.nativeInputId,
          locallyHandled: input.locallyHandled
        }))
      }
    })
  }
}

export type CompactDurableStoreResult = 'compacted' | 'unchanged' | 'deferred'

export async function compactDurableStoreFile(
  store: AgentDurableStoreRow,
  snapshot: DurableStoreRetentionSnapshot,
  destinationFileName: string
): Promise<CompactDurableStoreResult> {
  if (
    !snapshot.contexts.length ||
    snapshot.durableStoreId !== store.id ||
    snapshot.contexts.some(
      (c) =>
        !c.nativeThreadId || !/^([1-9]\d*)$/.test(c.nativeThreadId) || !Number.isSafeInteger(Number(c.nativeThreadId))
    )
  )
    return 'deferred'
  const source = application.getPath('feature.agents.durable.stores', store.fileName)
  const analysis = analyzeSqliteStoreRetention(source, retentionRequest(store.id, snapshot))
  if (analysis.status === 'deferred') return 'deferred'
  const storage = await openDurableStorage(store, 'ro', { migration: 'forbid' })
  try {
    if (!(await settled(storage))) return 'deferred'
    for (const claim of snapshot.contexts) {
      if (!(await matchesDurableContext(storage, Number(claim.nativeThreadId) as ConversationId, claim.id, ctx)))
        return 'deferred'
    }
  } finally {
    await storage.close(ctx)
  }
  if (analysis.status === 'unchanged') return 'unchanged'
  const destination = application.getPath('feature.agents.durable.stores', destinationFileName)
  const hasSidecars = () =>
    ['-wal', '-shm', '-journal'].some((suffix) => lstatSync(destination + suffix, { throwIfNoEntry: false }))
  await copyRetainedSqliteStore(source, destination, analysis.plan)
  if (hasSidecars()) return 'deferred'
  const rebuilt = await openDurableStorage({ ...store, fileName: destinationFileName }, 'rw')
  try {
    for (const claim of snapshot.contexts) {
      const id = Number(claim.nativeThreadId) as ConversationId
      if (!(await rebuilt.conversation(id, ctx)) || !(await matchesDurableContext(rebuilt, id, claim.id, ctx)))
        return 'deferred'
      for (const row of claim.checkpoints) {
        const cp = checkpoint(row.checkpoint)
        if (
          cp &&
          cp.backendId === store.id &&
          !(await rebuilt.entry(Number(cp.conversationId) as ConversationId, Number(cp.entryId) as EntryId, ctx))
        )
          return 'deferred'
      }
    }
    if (!(await settled(rebuilt))) return 'deferred'
  } finally {
    await rebuilt.close(ctx)
  }
  return hasSidecars() ? 'deferred' : 'compacted'
}
