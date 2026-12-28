import { expect } from '@playwright/test'

import {
  MCP_EVENTS_CIRCUIT_BREAKER_LIMIT,
  McpEventSubscriptionSummarySchema,
  type McpEventSubscriptionSummary
} from '@shared/types/mcpEvents'

import { evaluateOwnedMainProcess, OWNED_APPLICATION_EXPRESSION } from '../../../../scripts/e2e/regression/debugBridge'
import type { RegressionApp } from '../RegressionApp'

/**
 * `CHERRY_INTERNAL_EVENTS_SERVER_ID` of `src/main/ai/mcp/servers/cherryInternalEvents.ts`: the only id
 * `McpEventSubscriptionService.resolveServerIdentity` accepts for Cherry's built-in signals, which publish
 * without an MCP server row or network (`cherry-tools` is the builtin tools server and is not in `mcpServerService`).
 */
export const INTERNAL_EVENTS_SERVER_ID = 'cherry-events'
/** `CHERRY_INTERNAL_EVENTS_SERVER_NAME`: the server name the session view prints on every internal watch. */
export const INTERNAL_EVENTS_SERVER_NAME = 'Cherry Studio Events'

/**
 * How a seeded watch ends up saved. `kill_switch` is left to the caller, which pauses it through the
 * `mcp.events.kill_all` IpcApi route; the others are written here by the service methods the product uses.
 * `paused` is paused with no reason, as the Pause button leaves it; `expiredAfterMs` saves a ttl watch that is
 * paused at once, so it stays paused after `expiresAt` passes instead of completing.
 */
export type SeededWatchOutcome =
  | 'kill_switch'
  | 'server_changed'
  | 'circuit_breaker'
  | 'paused'
  | { transportError: string }
  | { expiredAfterMs: number }

/** The ttl of an `expiredAfterMs` outcome; every other outcome saves a persistent watch. */
const ttlMsOf = (outcome: SeededWatchOutcome): number | undefined =>
  typeof outcome === 'object' && 'expiredAfterMs' in outcome ? outcome.expiredAfterMs : undefined

export interface SeededMcpEventWatch {
  /** Names the entry for the caller; the returned summaries carry no key and are not in spec order. */
  key: string
  scope: 'session' | 'agent'
  eventName: string
  instruction: string
  outcome: SeededWatchOutcome
}

/**
 * Creates saved MCP event watches of one Agent through the owned application's McpEventSubscriptionService,
 * then gives each one its saved outcome. `createSubscription` is the entry point of the `mcp_events_watch`
 * Agent tool, which itself needs an interactive model turn; the circuit breaker is tripped by `flushBatch`
 * once the record carries the unattended-fire count and a pending batch; server changes and transport errors
 * are paused with `pauseSubscription`, the write `invalidateForServerChange` and `runExternalLoop` perform.
 * No model, network or external MCP server is involved.
 *
 * @returns the Agent's watches as the DataApi projects them (newest-updated first, not in spec order), with every
 *   outcome but the kill switch applied.
 */
export async function seedOwnedMcpEventWatches(
  app: RegressionApp,
  input: { agentId: string; sessionId: string; watches: SeededMcpEventWatch[] }
): Promise<McpEventSubscriptionSummary[]> {
  const { agentId, sessionId, watches } = input
  const created = await evaluateOwnedMainProcess<unknown[]>(
    app.record,
    `(async () => {
    const service = ${OWNED_APPLICATION_EXPRESSION}.get('McpEventSubscriptionService')
    const created = []
    for (const watch of ${JSON.stringify(watches)}) {
      const ttlMs = typeof watch.outcome === 'object' && 'expiredAfterMs' in watch.outcome ? watch.outcome.expiredAfterMs : undefined
      const summary = await service.createSubscription({
        scope: watch.scope,
        agentId: ${JSON.stringify(agentId)},
        sessionId: watch.scope === 'session' ? ${JSON.stringify(sessionId)} : null,
        serverId: ${JSON.stringify(INTERNAL_EVENTS_SERVER_ID)},
        eventName: watch.eventName,
        ...(ttlMs === undefined ? { lifecycle: 'persistent' } : { lifecycle: 'ttl', ttlMs }),
        instruction: watch.instruction,
        permissionProfile: 'readonly_notify'
      })
      // Paused here, before its expiry timer can run; the pause clears that timer, so the record outlives its ttl.
      if (ttlMs !== undefined && !service.pauseSubscription(summary.id))
        throw new Error('Seeded ttl watch ' + summary.id + ' could not be paused')
      created.push(summary)
    }
    return created
  })()`
  )
  const ids = created.map((summary) => McpEventSubscriptionSummarySchema.parse(summary).id)
  expect(ids, 'every requested watch must be created').toHaveLength(watches.length)
  const outcomes = watches.flatMap((watch, index) =>
    watch.outcome === 'kill_switch' || ttlMsOf(watch.outcome) !== undefined
      ? []
      : [{ id: ids[index]!, outcome: watch.outcome }]
  )
  return evaluateOwnedMainProcess<McpEventSubscriptionSummary[]>(
    app.record,
    `(async () => {
    const application = ${OWNED_APPLICATION_EXPRESSION}
    const service = application.get('McpEventSubscriptionService')
    const jobManager = application.get('JobManager')
    for (const { id, outcome } of ${JSON.stringify(outcomes)}) {
      if (outcome === 'circuit_breaker') {
        // The breaker only trips while the watch is active with a batch to flush; arm both, then flush.
        const schedule = await jobManager.getJobScheduleById(id)
        if (!schedule || schedule.type !== 'mcp.event') throw new Error('Seeded breaker watch has no mcp.event schedule')
        const armed = jobManager.updateJobSchedule(id, {
          metadata: {
            ...schedule.metadata,
            consecutiveAutoFires: ${MCP_EVENTS_CIRCUIT_BREAKER_LIMIT},
            pendingBatch: { events: [{ eventId: 'regression-breaker', timestamp: new Date().toISOString() }], truncated: false }
          }
        })
        if (!armed) throw new Error('Seeded breaker watch could not record its unattended fires')
        await service.flushBatch(id)
        continue
      }
      const reason =
        outcome === 'server_changed' ? { code: 'server_changed' } : outcome === 'paused' ? undefined : outcome.transportError
      if (!service.pauseSubscription(id, reason)) throw new Error('Seeded watch ' + id + ' could not be paused')
    }
    return service.listSubscriptions({ agentId: ${JSON.stringify(agentId)} })
  })()`
  )
}
