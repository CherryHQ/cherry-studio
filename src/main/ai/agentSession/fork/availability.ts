import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'

import { AgentSessionForkSourceError, agentSessionForkService } from '@data/services/AgentSessionForkService'
import { AgentSessionForkError, type RuntimeForkProbeCandidate } from '@main/ai/runtime/fork'
import { isAgentSessionForkFailureReason, type AgentSessionForkAvailabilityDecision } from '@shared/ai/agentSessionFork'

import { runtimeDriverRegistry } from '../../runtime/registry'
import type { AgentSessionRuntimeDriver } from '../../runtime/types'
import { prepareForkGroup, prepareForkHistory } from './AgentSessionForkOperations'

const unknown: AgentSessionForkAvailabilityDecision = { enabled: null, reason: 'operation_failed' }

function decision(error: unknown): AgentSessionForkAvailabilityDecision {
  if (
    (error instanceof AgentSessionForkError || error instanceof AgentSessionForkSourceError) &&
    isAgentSessionForkFailureReason(error.reason) &&
    error.reason !== 'operation_failed'
  )
    return { enabled: false, reason: error.reason }
  return unknown
}

type Snapshot = ReturnType<typeof agentSessionForkService.readAvailabilitySnapshot>
type Request = {
  messageId: string
  source: ReturnType<Snapshot>
  excludedIds: string[]
  candidates: RuntimeForkProbeCandidate[]
}

export async function getForkAvailability(sourceSessionId: string, messageIds: readonly string[]) {
  const ids = [...new Set(messageIds)]
  const results = new Map<string, AgentSessionForkAvailabilityDecision>()
  if (!ids.length) return { items: [] }
  let snapshot: Snapshot
  try {
    snapshot = agentSessionForkService.readAvailabilitySnapshot(sourceSessionId, ids)
  } catch (error) {
    return { items: ids.map((messageId) => ({ messageId, availability: decision(error) })) }
  }
  const batches = new Map<AgentSessionRuntimeDriver, Request[]>()
  for (const messageId of ids) {
    if (messageId !== ids[0]) await setImmediate()
    try {
      const preliminary = snapshot(messageId)
      const driver = runtimeDriverRegistry.getAgentSessionDriver(preliminary.agent.type)
      const { source, groups, excludedIds } = prepareForkHistory(messageId, preliminary, driver, (excluded) =>
        excluded.length ? snapshot(messageId, excluded) : preliminary
      )
      if (!driver?.probeFork || !groups.length) continue
      const candidates = groups.map((group) => {
        const { selected, checkpoints } = prepareForkGroup(driver, group)
        return {
          messageId: group.rows.at(-1)!.id,
          checkpoint: selected.anchor.checkpoint,
          checkpoints,
          cwd: source.environment?.path ?? source.workspace.path
        }
      })
      const batch = batches.get(driver) ?? []
      batch.push({ messageId, source, excludedIds, candidates })
      batches.set(driver, batch)
    } catch (error) {
      results.set(messageId, decision(error))
    }
  }
  for (const [driver, batch] of batches) {
    let probed: ReadonlyMap<string, AgentSessionForkAvailabilityDecision>
    try {
      const unique = new Map(batch.flatMap(({ candidates }) => candidates.map((c) => [c.messageId, c] as const)))
      probed = await driver.probeFork!([...unique.values()])
    } catch {
      probed = new Map()
    }
    let refresh: Snapshot
    try {
      refresh = agentSessionForkService.readAvailabilitySnapshot(
        sourceSessionId,
        batch.map((item) => item.messageId)
      )
    } catch (error) {
      for (const { messageId } of batch) results.set(messageId, decision(error))
      continue
    }
    for (const { messageId, candidates, source, excludedIds } of batch) {
      if (messageId !== batch[0].messageId) await setImmediate()
      try {
        const current = refresh(messageId, excludedIds)
        if (
          current.agent.type !== source.agent.type ||
          current.agent.id !== source.agent.id ||
          current.workspace.id !== source.workspace.id ||
          current.workspace.path !== source.workspace.path ||
          current.environment?.id !== source.environment?.id ||
          current.environment?.path !== source.environment?.path ||
          current.environment?.releasedAt !== source.environment?.releasedAt ||
          current.session.model !== source.session.model ||
          !isDeepStrictEqual(current.session.localModel, source.session.localModel) ||
          !isDeepStrictEqual(current.contexts, source.contexts) ||
          !isDeepStrictEqual(current.messages, source.messages)
        )
          throw new AgentSessionForkSourceError('source_changed')
        const decisions = candidates.map((c) => probed.get(c.messageId) ?? unknown)
        results.set(
          messageId,
          decisions.find((d) => d.enabled === false) ??
            (decisions.every((d) => d.enabled) ? { enabled: true } : unknown)
        )
      } catch (error) {
        results.set(messageId, decision(error))
      }
    }
  }
  return { items: ids.map((messageId) => ({ messageId, availability: results.get(messageId) ?? unknown })) }
}
