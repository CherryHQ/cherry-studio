import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useDataChange } from '@data/hooks/useDataChange'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import {
  type AgentSessionForkAvailabilityDecision,
  AgentSessionForkAvailabilityDecisionSchema
} from '@shared/ai/agentSessionFork'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryUIMessage } from '@shared/data/types/message'

const logger = loggerService.withContext('agentSessionForkAvailability')
const unknown: AgentSessionForkAvailabilityDecision = { enabled: null, reason: 'operation_failed' }
const persistedId = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type Scope = {
  sourceSessionId?: string
  agentId?: string
  values: Map<string, AgentSessionForkAvailabilityDecision>
  candidates: string[]
  queued: Set<string>
  requesting: Set<string>
  inFlight?: Promise<void>
  generation: number
  active: boolean
}

export function useAgentSessionForkAvailability({
  sourceSessionId,
  agentId,
  messages,
  historyActions,
  enabled
}: {
  sourceSessionId?: string
  agentId?: string
  historyActions?: Readonly<Record<string, AgentSessionHistoryActions | undefined>>
  messages: readonly CherryUIMessage[]
  enabled: boolean
}) {
  const scope = useMemo<Scope>(
    () => ({
      sourceSessionId,
      agentId,
      values: new Map(),
      candidates: [],
      queued: new Set(),
      requesting: new Set(),
      generation: 0,
      active: false
    }),
    [sourceSessionId, agentId]
  )
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const [snapshot, setSnapshot] = useState<{
    scope: Scope
    values: ReadonlyMap<string, AgentSessionForkAvailabilityDecision>
  }>(() => ({ scope, values: new Map() }))
  const key = messages
    .filter(
      (message) =>
        message.role === 'assistant' &&
        message.metadata?.status === 'success' &&
        persistedId.test(message.id) &&
        (!historyActions || historyActions[message.id]?.fork === null)
    )
    .map((message) => message.id)
    .join(',')
  scope.candidates = key ? key.split(',') : []
  const publish = useCallback(() => {
    if (scope.active && scopeRef.current === scope) setSnapshot({ scope, values: new Map(scope.values) })
  }, [scope])
  const get = useCallback((id: string) => scopeRef.current.values.get(id), [])
  const revalidate = useCallback(
    (ids?: readonly string[]): Promise<void> => {
      const { sourceSessionId } = scope
      if (!enabled || !sourceSessionId || !scope.active || scopeRef.current !== scope) return Promise.resolve()
      const candidates = new Set(scope.candidates)
      for (const id of ids ?? scope.candidates) {
        if (candidates.has(id)) {
          scope.queued.add(id)
        }
      }
      publish()
      if (scope.inFlight) return scope.inFlight
      const generation = scope.generation
      const isCurrent = () => scope.active && scopeRef.current === scope && scope.generation === generation
      const run = async () => {
        while (isCurrent() && scope.queued.size) {
          const pending = [...scope.queued]
          scope.queued.clear()
          scope.requesting = new Set(pending)
          for (let offset = 0; offset < pending.length; offset += 200) {
            const batch = pending.slice(offset, offset + 200)
            let timer: ReturnType<typeof setTimeout> | undefined
            let items: unknown
            try {
              const result = await Promise.race([
                ipcApi.request('ai.agent.session.fork_availability', { sourceSessionId, messageIds: batch }),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => reject(new Error('Fork availability deadline')), 3000)
                })
              ])
              items = result?.items
            } catch (error) {
              logger.warn('Fork availability request failed', { error })
            } finally {
              clearTimeout(timer)
            }
            if (!isCurrent()) return
            const found = new Map<string, AgentSessionForkAvailabilityDecision>()
            const duplicates = new Set<string>()
            if (Array.isArray(items)) {
              for (const item of items) {
                if (!item || typeof item.messageId !== 'string' || !batch.includes(item.messageId)) continue
                if (Object.keys(item).length !== 2 || !Object.hasOwn(item, 'availability')) {
                  found.set(item.messageId, unknown)
                  continue
                }
                if (found.has(item.messageId) || duplicates.has(item.messageId)) {
                  duplicates.add(item.messageId)
                  found.delete(item.messageId)
                  continue
                }
                const parsed = AgentSessionForkAvailabilityDecisionSchema.safeParse(item.availability)
                found.set(item.messageId, parsed.success ? parsed.data : unknown)
              }
            }
            for (const id of batch) {
              scope.requesting.delete(id)
              if (!scope.queued.has(id) && scope.candidates.includes(id)) scope.values.set(id, found.get(id) ?? unknown)
            }
            publish()
          }
        }
      }
      scope.inFlight = run().finally(() => {
        if (scope.generation !== generation) return
        scope.requesting.clear()
        scope.inFlight = undefined
      })
      return scope.inFlight
    },
    [enabled, scope, publish]
  )
  const invalidate = useCallback(() => {
    void revalidate()
  }, [revalidate])
  useEffect(() => {
    scope.active = true
    return () => {
      scope.active = false
      // Activity preserves this scope while hidden. Retry unfinished batches on reveal.
      scope.generation += 1
      for (const id of scope.requesting) scope.queued.add(id)
      scope.requesting.clear()
      scope.inFlight = undefined
    }
  }, [scope])
  useEffect(() => {
    const candidates = new Set(scope.candidates)
    for (const id of scope.values.keys()) if (!candidates.has(id)) scope.values.delete(id)
    for (const id of scope.queued) if (!candidates.has(id)) scope.queued.delete(id)
    const missing = scope.candidates.filter(
      (id) => !scope.values.has(id) && !scope.queued.has(id) && !scope.requesting.has(id)
    )
    if (missing.length || scope.queued.size) void revalidate(missing)
    else publish()
  }, [key, scope, revalidate, publish])
  useDataChange(enabled && sourceSessionId ? '/agent-sessions/:sessionId/messages' : [], invalidate, {
    routeParams: { sessionId: sourceSessionId ?? '' }
  })
  useDataChange(enabled && scope.agentId ? ['/agents', '/agents/:agentId'] : [], (effects) => {
    if (effects.some((effect) => !effect.entityIds || effect.entityIds.includes(scope.agentId!))) invalidate()
  })
  useEffect(() => {
    if (!enabled) return
    window.addEventListener('focus', invalidate)
    return () => window.removeEventListener('focus', invalidate)
  }, [enabled, invalidate])
  return {
    byMessageId: snapshot.scope === scope ? snapshot.values : new Map<string, AgentSessionForkAvailabilityDecision>(),
    get,
    revalidate,
    invalidate
  }
}
