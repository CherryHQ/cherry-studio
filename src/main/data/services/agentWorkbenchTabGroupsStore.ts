import { inArray } from 'drizzle-orm'
import { chunk } from 'es-toolkit'

import { application } from '@application'
import { agentSessionTable as sessionsTable } from '@data/db/schemas/agentSession'
import { loggerService } from '@logger'
import {
  AGENT_WORKBENCH_TAB_GROUPS_TEMPLATE_KEY,
  agentWorkbenchTabGroupsKey,
  extractAgentWorkbenchSessionId,
  isValidAgentWorkbenchSessionKeySegment
} from '@shared/data/cache/agentWorkbenchTabGroups'
import type { AgentWorkbenchSessionTabGroups } from '@shared/data/cache/cacheValueTypes'

const logger = loggerService.withContext('AgentWorkbenchTabGroupsStore')
const SQLITE_INARRAY_CHUNK = 500

function tryGetCacheService() {
  try {
    return application.get('CacheService')
  } catch {
    return undefined
  }
}

function tryGetDb() {
  try {
    return application.get('DbService')?.getDb?.()
  } catch {
    return undefined
  }
}

/**
 * Coordinates main-authoritative persistence for Agent Workbench tab groups:
 * - Prunes orphaned entries whose session row no longer exists in SQLite on boot.
 * - Seeds surviving per-session placements into SharedCache for renderer hydration.
 * - Atomically merges single-session updates from any window into `MainPersistCache`
 *   so detached windows never clobber sibling sessions via stale whole-map writes.
 */
export function initAgentWorkbenchTabGroupsStore(): () => void {
  const cache = tryGetCacheService()
  if (!cache?.getPersist || !cache.setPersist || !cache.setShared || !cache.subscribeSharedChange) {
    return () => {}
  }

  const persisted = cache.getPersist('agent.workbench.tab_groups')
  const persistedIds = Object.keys(persisted)
  let survivingEntries = Object.entries(persisted).filter(([id]) => isValidAgentWorkbenchSessionKeySegment(id))

  if (persistedIds.length > 0) {
    const db = tryGetDb()
    if (db) {
      const existingIds = new Set<string>()
      const queryIds = survivingEntries.map(([id]) => id)
      for (const idChunk of chunk(queryIds, SQLITE_INARRAY_CHUNK)) {
        for (const row of db
          .select({ id: sessionsTable.id })
          .from(sessionsTable)
          .where(inArray(sessionsTable.id, idChunk))
          .all()) {
          existingIds.add(row.id)
        }
      }
      survivingEntries = survivingEntries.filter(([id]) => existingIds.has(id))
    }

    if (survivingEntries.length !== persistedIds.length) {
      cache.setPersist('agent.workbench.tab_groups', Object.fromEntries(survivingEntries))
    }
  }

  for (const [sessionId, placement] of survivingEntries) {
    cache.setShared(agentWorkbenchTabGroupsKey(sessionId), placement)
  }

  const unsubscribe = cache.subscribeSharedChange(
    AGENT_WORKBENCH_TAB_GROUPS_TEMPLATE_KEY,
    (newValue, _oldValue, concreteKey) => {
      const sessionId = extractAgentWorkbenchSessionId(concreteKey)
      if (!sessionId) return

      try {
        const current = cache.getPersist('agent.workbench.tab_groups')
        if (newValue == null) {
          if (!(sessionId in current)) return
          const next = { ...current }
          delete next[sessionId]
          cache.setPersist('agent.workbench.tab_groups', next)
          return
        }

        cache.setPersist('agent.workbench.tab_groups', {
          ...current,
          [sessionId]: {
            rightKeys: newValue.rightKeys ? [...newValue.rightKeys] : [],
            bottomKeys: newValue.bottomKeys ? [...newValue.bottomKeys] : [],
            rightActiveKey: newValue.rightActiveKey ?? null,
            bottomActiveKey: newValue.bottomActiveKey ?? null,
            rightOpen: Boolean(newValue.rightOpen),
            bottomOpen: Boolean(newValue.bottomOpen)
          }
        })
      } catch (error) {
        logger.warn('Failed to persist Agent Workbench tab group update', error as Error, { sessionId })
      }
    }
  )

  return unsubscribe
}

/** Evicts permanently deleted sessions from both Main persist and cross-window SharedCache. */
export function evictAgentWorkbenchTabGroups(sessionIds: readonly string[]): void {
  const uniqueIds = Array.from(new Set(sessionIds)).filter((id) => isValidAgentWorkbenchSessionKeySegment(id))
  if (uniqueIds.length === 0) return

  const cache = tryGetCacheService()
  if (!cache) return

  if (cache.getPersist && cache.setPersist) {
    const current = cache.getPersist('agent.workbench.tab_groups')
    const removeSet = new Set(uniqueIds)
    let changed = false
    const next: Record<string, AgentWorkbenchSessionTabGroups> = {}
    for (const [id, placement] of Object.entries(current)) {
      if (removeSet.has(id)) {
        changed = true
      } else {
        next[id] = placement
      }
    }
    if (changed) {
      cache.setPersist('agent.workbench.tab_groups', next)
    }
  }

  if (cache.deleteShared) {
    for (const id of uniqueIds) {
      cache.deleteShared(agentWorkbenchTabGroupsKey(id))
    }
  }
}
