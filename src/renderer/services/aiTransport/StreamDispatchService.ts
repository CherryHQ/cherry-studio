import { loggerService } from '@logger'
import { cacheService } from '@renderer/data/CacheService'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import { buildAgentSessionTopicId, extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import {
  classifyTurn,
  type AiStreamOpenRequest,
  type AiStreamOpenResponse,
  type TopicStatusSnapshotEntry
} from '@shared/ai/transport'

import { getStreamBlockedMessage } from './getStreamBlockedMessage'

const logger = loggerService.withContext('StreamDispatchService')
const TURN_STATUS_PROPAGATION_GRACE_MS = 5_000

export type StreamDispatchResult =
  | { ok: true; topicId: string; ack: AiStreamOpenResponse }
  | { ok: false; topicId: string; error: Error }

type Listener = (result: StreamDispatchResult) => void

interface StartingTurn {
  count: number
  started: boolean
  sawStatusTransition: boolean
  baselineKey: `topic.stream.statuses.${string}`
  baseline: TopicStatusSnapshotEntry | null | undefined
  stopObserving: () => void
  graceTimer?: ReturnType<typeof setTimeout>
}

function normalizeDispatchTopicId(topicId: string): string {
  return isAgentSessionTopic(topicId) ? buildAgentSessionTopicId(extractAgentSessionId(topicId)) : topicId
}

function resolveStatusKey(topicId: string): {
  routeKey?: ReturnType<typeof AGENT_SESSION_STREAM_TOPIC_CACHE_KEY>
  key: `topic.stream.statuses.${string}`
} {
  if (!isAgentSessionTopic(topicId)) {
    return { key: `topic.stream.statuses.${topicId}` as const }
  }
  const sessionId = extractAgentSessionId(topicId)
  const routeKey = AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(sessionId)
  const activeTopicId = cacheService.getShared(routeKey) ?? buildAgentSessionTopicId(sessionId)
  return { routeKey, key: `topic.stream.statuses.${activeTopicId}` as const }
}

function hasNewTurnStatus(
  currentKey: `topic.stream.statuses.${string}`,
  latest: TopicStatusSnapshotEntry | null | undefined,
  baselineKey: `topic.stream.statuses.${string}`,
  baseline: TopicStatusSnapshotEntry | null | undefined
): boolean {
  if (currentKey !== baselineKey) return true
  if (classifyTurn(latest?.status).isTurnActive && !classifyTurn(baseline?.status).isTurnActive) return true
  if (!latest) return false
  if (!baseline) return true
  if (latest.turnId && baseline.turnId) return latest.turnId !== baseline.turnId
  if (latest.lastCompletedAt !== undefined && latest.lastCompletedAt !== baseline.lastCompletedAt) return true
  return false
}

/**
 * Dispatches `ai.stream.open` requests, tracks in-flight turn starts across the
 * pre-status propagation window, and fans resolved acks (or errors) out to
 * per-topic listeners registered via {@link subscribe}.
 */
class StreamDispatchService {
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly startingTurns = new Map<string, StartingTurn>()
  private readonly startingListeners = new Map<string, Set<() => void>>()

  private notify(result: StreamDispatchResult): void {
    const subs = this.listeners.get(result.topicId)
    if (!subs) return
    for (const cb of [...subs]) {
      try {
        cb(result)
      } catch (err) {
        logger.warn('stream dispatch listener threw', { topicId: result.topicId, err })
      }
    }
  }

  private notifyStarting(topicId: string): void {
    const subs = this.startingListeners.get(topicId)
    if (!subs) return
    for (const cb of [...subs]) {
      try {
        cb()
      } catch (err) {
        logger.warn('stream starting listener threw', { topicId, err })
      }
    }
  }

  private clearStarting(topicId: string): void {
    const entry = this.startingTurns.get(topicId)
    if (!entry) return
    if (entry.graceTimer !== undefined) clearTimeout(entry.graceTimer)
    entry.stopObserving()
    this.startingTurns.delete(topicId)
    this.notifyStarting(topicId)
  }

  isStarting(topicId: string): boolean {
    if (!topicId) return false
    return this.startingTurns.has(normalizeDispatchTopicId(topicId))
  }

  subscribeStarting(topicId: string, listener: () => void): () => void {
    const key = normalizeDispatchTopicId(topicId)
    let subs = this.startingListeners.get(key)
    if (!subs) {
      subs = new Set()
      this.startingListeners.set(key, subs)
    }
    subs.add(listener)
    return () => {
      subs.delete(listener)
      if (subs.size === 0) this.startingListeners.delete(key)
    }
  }

  beginTurnStart(topicId: string): (started?: boolean) => void {
    if (!topicId) return () => {}
    const key = normalizeDispatchTopicId(topicId)
    let entry = this.startingTurns.get(key)
    if (entry) {
      if (entry.graceTimer !== undefined) {
        clearTimeout(entry.graceTimer)
        entry.graceTimer = undefined
      }
      entry.count += 1
    } else {
      const initial = resolveStatusKey(key)
      const baseline = cacheService.getShared(initial.key)
      const created: StartingTurn = {
        count: 1,
        started: false,
        sawStatusTransition: false,
        baselineKey: initial.key,
        baseline,
        stopObserving: () => {}
      }
      const onStatusChange = () => {
        if (this.startingTurns.get(key) !== created) return
        const current = resolveStatusKey(key)
        const latest = cacheService.getShared(current.key)
        if (!hasNewTurnStatus(current.key, latest, created.baselineKey, created.baseline)) return
        created.sawStatusTransition = true
        if (created.count === 0) this.clearStarting(key)
      }
      let offStatus = cacheService.subscribe(initial.key, onStatusChange)
      const offTopic = initial.routeKey
        ? cacheService.subscribe(initial.routeKey, () => {
            offStatus()
            const next = resolveStatusKey(key)
            offStatus = cacheService.subscribe(next.key, onStatusChange)
            onStatusChange()
          })
        : undefined
      created.stopObserving = () => {
        offTopic?.()
        offStatus()
      }
      this.startingTurns.set(key, created)
      entry = created
    }

    let finished = false
    return (started = false) => {
      if (finished) return
      finished = true
      if (this.startingTurns.get(key) !== entry) return
      if (started) entry.started = true
      entry.count = Math.max(0, entry.count - 1)
      if (entry.count > 0) return

      const current = resolveStatusKey(key)
      const latest = cacheService.getShared(current.key)
      if (
        !entry.started ||
        entry.sawStatusTransition ||
        hasNewTurnStatus(current.key, latest, entry.baselineKey, entry.baseline)
      ) {
        this.clearStarting(key)
        return
      }

      // Hold briefly after an admitted dispatch until SharedCache delivers the new turn status.
      entry.graceTimer = setTimeout(() => {
        if (this.startingTurns.get(key) === entry) this.clearStarting(key)
      }, TURN_STATUS_PROPAGATION_GRACE_MS)
      entry.graceTimer.unref?.()
    }
  }

  async trackTurnStart<T>(
    topicId: string,
    run: () => Promise<T>,
    isStarted: (result: T) => boolean = () => true
  ): Promise<T> {
    const finish = this.beginTurnStart(topicId)
    let started = false
    try {
      const result = await run()
      started = isStarted(result)
      return result
    } finally {
      finish(started)
    }
  }

  async dispatch(topicId: string, request: AiStreamOpenRequest): Promise<StreamDispatchResult> {
    const finish = this.beginTurnStart(topicId)
    let result: StreamDispatchResult
    let started = false
    try {
      const ack = await ipcApi.request('ai.stream.open', request)
      started = ack.mode !== 'blocked'
      if (ack.mode === 'blocked') toast.error(getStreamBlockedMessage(ack))
      result = { ok: true, topicId, ack }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      logger.error('streamOpen IPC failed', err)
      result = { ok: false, topicId, error: err }
    } finally {
      finish(started)
    }
    this.notify(result)
    return result
  }

  subscribe(topicId: string, listener: Listener): () => void {
    let subs = this.listeners.get(topicId)
    if (!subs) {
      subs = new Set()
      this.listeners.set(topicId, subs)
    }
    subs.add(listener)
    return () => {
      subs.delete(listener)
      if (subs.size === 0) this.listeners.delete(topicId)
    }
  }

  dispose(): void {
    for (const key of [...this.startingTurns.keys()]) this.clearStarting(key)
  }
}

export const streamDispatchService = new StreamDispatchService()
