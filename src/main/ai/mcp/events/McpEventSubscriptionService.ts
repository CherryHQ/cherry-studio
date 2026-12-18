import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import {
  MCP_EVENT_SCHEDULE_TYPE,
  MCP_EVENT_TRIGGER_DRIVER,
  type McpEventPendingBatch,
  type McpEventScheduleMetadata,
  type McpEventScheduleTemplate,
  McpEventTriggerConfigSchema,
  type ProjectedMcpEventRecord,
  eventRecordToSummary,
  mcpAutomationReadService,
  parseMcpEventTriggerConfig,
  projectMcpEventRecord,
  readMcpEventScheduleMetadata,
  readMcpEventScheduleTemplate
} from '@data/services/McpAutomationReadService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { frameMcpEventsBatch } from '@main/ai/agents/scheduledTriggerFraming'
import {
  classifyDesktopEventSupport,
  type EventOccurrence,
  isPermanentEventRpcError,
  type McpEventStreamNotification,
  normalizeEventPollMs,
  validateEventArgumentsAgainstSchema
} from '@main/ai/mcp/extensions/events'
import {
  CHERRY_INTERNAL_EVENTS_SERVER_ID,
  CHERRY_INTERNAL_EVENTS_SERVER_KEY,
  CHERRY_INTERNAL_EVENTS_SERVER_NAME,
  cherryInternalEventBus
} from '@main/ai/mcp/servers/cherryInternalEvents'
import { startAgentSessionRun, type StreamListener } from '@main/ai/streamManager'
import { createInFlightWorkTracker } from '@main/core/concurrency/inFlightWork'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import type { ExternalTrigger } from '@shared/data/api/schemas/jobs'
import type {
  McpEventCatalogItem,
  McpEventPermissionProfile,
  McpEventSubscriptionLifecycle,
  McpEventSubscriptionScope,
  McpEventSubscriptionStatus,
  McpEventSubscriptionSummary
} from '@shared/types/mcpEvents'
import { KeyedMutex } from '@shared/utils/async'

export { MCP_EVENT_SCHEDULE_TYPE, type McpEventPendingBatch }

export interface McpEventRunJobInput {
  eventName: string
  serverId: string
  batchSize: number
  truncated: boolean
}

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'mcp.event': McpEventRunJobInput
  }
}

const logger = loggerService.withContext('McpEventSubscriptionService')

export const MCP_EVENTS_CIRCUIT_BREAKER_LIMIT = 15
export const DEFAULT_EVENT_DEBOUNCE_MS = 3_000
const MAX_EVENT_DEBOUNCE_MS = 10_000
const RECENT_EVENT_ID_WINDOW = 200
const STREAM_RECONNECT_MAX_BACKOFF_MS = 30_000
const MAX_TIMEOUT_MS = 2_147_483_647
const BUSY_RETRY_DELAY_MS = 5_000
const MAX_PENDING_BATCH_EVENTS = 100
const MAX_PENDING_BATCH_BYTES = 128 * 1024
const MAX_EARLY_NOTIFICATIONS_PER_STREAM = 1_000
const MAX_TOTAL_EARLY_NOTIFICATIONS = 2_000
const MAX_EARLY_STREAMS = 64
const STREAM_HEALTHY_MIN_UPTIME_MS = 1_000

interface EarlyStreamBuffer {
  serverId: string
  initialActive?: Extract<McpEventStreamNotification, { kind: 'active' }>
  notifications: McpEventStreamNotification[]
  terminated: Extract<McpEventStreamNotification, { kind: 'terminated' }> | null
  truncated: boolean
  overflowCursor?: string
  overflowHeartbeatMs?: number
}

class McpEventAdmissionAbortedError extends Error {
  constructor() {
    super('MCP event subscription is no longer eligible for admission')
    this.name = 'McpEventAdmissionAbortedError'
  }
}

function boundPendingBatch(events: McpEventPendingBatch['events'], baseTruncated: boolean): McpEventPendingBatch {
  let truncated = baseTruncated
  let bounded = events
  if (bounded.length > MAX_PENDING_BATCH_EVENTS) {
    bounded = bounded.slice(-MAX_PENDING_BATCH_EVENTS)
    truncated = true
  }
  while (bounded.length > 1 && Buffer.byteLength(JSON.stringify(bounded), 'utf8') > MAX_PENDING_BATCH_BYTES) {
    bounded = bounded.slice(1)
    truncated = true
  }
  if (bounded.length === 1 && Buffer.byteLength(JSON.stringify(bounded), 'utf8') > MAX_PENDING_BATCH_BYTES) {
    const only = bounded[0]
    bounded = [{ eventId: only.eventId, ...(only.timestamp ? { timestamp: only.timestamp } : {}) }]
    truncated = true
  }
  return { events: bounded, truncated }
}

class McpEventRunListener implements StreamListener {
  readonly id: string
  private alive = true

  constructor(subscriptionId: string) {
    this.id = `mcp-event-trigger:${subscriptionId}`
  }

  onChunk(): void {}
  onDone(): void {
    this.alive = false
  }
  onPaused(): void {
    this.alive = false
  }
  onError(): void {
    this.alive = false
  }
  isAlive(): boolean {
    return this.alive
  }
}

interface RunnerState {
  serverId: string
  controller: AbortController
  streamId?: string
  closeStream?: () => void
  heartbeatMs?: number
  lastHeartbeatAt: number
  lastHeartbeatReset?: () => void
  internalUnsub?: () => void
}

export interface CreateMcpEventSubscriptionInput {
  scope: McpEventSubscriptionScope
  agentId: string
  sessionId?: string | null
  serverId: string
  eventName: string
  arguments?: Record<string, unknown>
  lifecycle: McpEventSubscriptionLifecycle
  ttlMs?: number
  debounceMs?: number
  instruction: string
  reuseSession?: boolean
  permissionProfile?: McpEventPermissionProfile
}

/**
 * Persistent coordinator for SEP-3415 MCP Events subscriptions backed by generic
 * external `job_schedule` rows (`type = 'mcp.event'`, `trigger.kind = 'external'`,
 * `trigger.driver = 'mcp_event'`) and `job` run logs:
 * auto-connects push streams with heartbeat watchdogs and polling fallback (>= 1,000 ms floor),
 * deduplicates and debounces event bursts into tainted batches, enforces consecutive-turn
 * circuit breaking (limit 15), and tears down cleanly on server disable or `serverKey` change.
 */
@Injectable('McpEventSubscriptionService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'DbService',
  'McpRuntimeService',
  'AgentSessionDeliveryService',
  'AgentSessionRuntimeService',
  'IpcApiService'
])
export class McpEventSubscriptionService extends BaseService {
  private readonly runners = new Map<string, RunnerState>()
  private readonly streamIndex = new Map<string, string>()
  private readonly pendingStreamOpens = new Map<string, number>()
  private readonly earlyStreamNotifications = new Map<string, EarlyStreamBuffer>()
  private readonly earlyOverflowServers = new Set<string>()
  private totalEarlyNotifications = 0
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly flushLocks = new KeyedMutex()
  private readonly pauseHolds = new Set<symbol>()
  private readonly inFlightWork = createInFlightWorkTracker()
  private stopping = false

  public get isWriteQuiesced(): boolean {
    return this.pauseHolds.size > 0
  }

  /** Pause all runners, timers, heartbeats, and autonomous DB writes for backup/restore quiescence. */
  public pause(reason?: string): Disposable {
    const token = Symbol(reason ?? 'mcp-event-pause')
    this.pauseHolds.add(token)
    if (this.pauseHolds.size === 1) {
      for (const id of [...this.runners.keys()]) this.stopRunner(id)
      this.clearEarlyStreamNotifications()
      for (const timer of this.debounceTimers.values()) clearTimeout(timer)
      this.debounceTimers.clear()
      for (const timer of this.expiryTimers.values()) clearTimeout(timer)
      this.expiryTimers.clear()
    }
    return {
      dispose: () => {
        if (!this.pauseHolds.delete(token) || this.pauseHolds.size > 0 || this.stopping) return
        this.recoverActiveSubscriptions()
      }
    }
  }

  /** Await settlement of all tracked stream/poll/flush work within `timeoutMs`. */
  public async drainInFlight(opts: { timeoutMs: number }): Promise<{ settled: boolean }> {
    return { settled: await this.inFlightWork.drain(opts) }
  }

  protected override onInit(): void {
    this.stopping = false
    try {
      const jobManager = application.get('JobManager')
      if (!jobManager.hasHandler(MCP_EVENT_SCHEDULE_TYPE)) {
        jobManager.registerHandler(MCP_EVENT_SCHEDULE_TYPE, {
          recovery: 'external',
          execute: async () => undefined
        })
      }
    } catch {
      // JobManager may not be initialized in isolated unit tests.
    }
    const runtime = application.get('McpRuntimeService')
    this.registerDisposable(
      runtime.onEventStreamNotification(({ serverId, notification }) => {
        this.handleStreamNotification(serverId, notification)
      })
    )
    this.registerDisposable(
      mcpServerService.onChanged(({ serverId }) => {
        this.handleServerConfigChanged(serverId)
      })
    )
    try {
      const sessionRuntime = application.get('AgentSessionRuntimeService')
      if (sessionRuntime?.onInteractiveTurnStarted) {
        this.registerDisposable(
          sessionRuntime.onInteractiveTurnStarted(({ sessionId }) => {
            this.resetConsecutiveAutoFiresForSession(sessionId)
          })
        )
      }
    } catch {
      // AgentSessionRuntimeService may be omitted in isolated unit tests.
    }
    const disposeInternalListChanged = cherryInternalEventBus.onListChanged(() => {
      if (this.stopping || this.isWriteQuiesced) return
      try {
        this.recoverActiveSubscriptions()
      } catch {
        // Ignore list_changed notifications before DbService is available in isolated tests.
      }
    })
    this.registerDisposable({ dispose: disposeInternalListChanged })
  }

  protected override async onAllReady(): Promise<void> {
    if (this.stopping || this.isWriteQuiesced) return
    this.recoverActiveSubscriptions()
  }

  protected override async onStop(): Promise<void> {
    this.stopping = true
    for (const id of [...this.runners.keys()]) this.stopRunner(id)
    this.clearEarlyStreamNotifications()
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    for (const timer of this.expiryTimers.values()) clearTimeout(timer)
    this.expiryTimers.clear()
    await this.inFlightWork.drain()
  }

  public async listCatalog(serverId?: string, signal?: AbortSignal): Promise<McpEventCatalogItem[]> {
    const items: McpEventCatalogItem[] = []
    if (!serverId || serverId === CHERRY_INTERNAL_EVENTS_SERVER_ID) {
      for (const descriptor of cherryInternalEventBus.listEvents()) {
        const support = classifyDesktopEventSupport(descriptor)
        items.push({
          serverId: CHERRY_INTERNAL_EVENTS_SERVER_ID,
          serverName: CHERRY_INTERNAL_EVENTS_SERVER_NAME,
          name: descriptor.name,
          title: descriptor.title,
          description: descriptor.description,
          inputSchema: descriptor.inputSchema,
          payloadSchema: descriptor.payloadSchema,
          delivery: descriptor.delivery,
          supported: support.supported,
          preferredMode: support.preferredMode,
          ...(support.supported ? {} : { unsupportedReason: support.unsupportedReason })
        })
      }
      if (serverId === CHERRY_INTERNAL_EVENTS_SERVER_ID) return items
    }

    const catalog = application.get('McpCatalogService')
    let servers: ReturnType<typeof mcpServerService.list>['items']
    if (serverId) {
      try {
        servers = [mcpServerService.getById(serverId)]
      } catch {
        return []
      }
    } else {
      servers = mcpServerService.list({ isActive: true }).items
    }
    for (const server of servers) {
      if (!server.isActive) continue
      try {
        const events = await catalog.listEvents(server.id, signal)
        for (const descriptor of events) {
          items.push({
            serverId: server.id,
            serverName: server.name,
            name: descriptor.name,
            title: descriptor.title,
            description: descriptor.description,
            inputSchema: descriptor.inputSchema,
            payloadSchema: descriptor.payloadSchema,
            delivery: descriptor.delivery,
            supported: descriptor.desktopSupport.supported,
            preferredMode: descriptor.desktopSupport.preferredMode,
            ...(descriptor.desktopSupport.supported
              ? {}
              : { unsupportedReason: descriptor.desktopSupport.unsupportedReason })
          })
        }
      } catch (error) {
        logger.debug('Skipping event discovery on unavailable MCP server', { serverId: server.id, error })
      }
    }
    return items
  }

  public async createSubscription(input: CreateMcpEventSubscriptionInput): Promise<McpEventSubscriptionSummary> {
    const identity = this.resolveServerIdentity(input.serverId)
    if (!identity || !identity.isActive) {
      throw new Error(`MCP server unavailable or disabled: ${input.serverId}`)
    }

    const catalog = await this.listCatalog(input.serverId)
    const descriptor = catalog.find((item) => item.name === input.eventName)
    if (!descriptor) {
      throw new Error(`Event "${input.eventName}" is not published by server "${identity.name}"`)
    }
    if (!descriptor.supported || !descriptor.preferredMode) {
      throw new Error(descriptor.unsupportedReason ?? `Event "${input.eventName}" is unsupported on desktop`)
    }
    if (identity.id === CHERRY_INTERNAL_EVENTS_SERVER_ID) {
      cherryInternalEventBus.validateArguments(input.eventName, input.arguments)
    }
    validateEventArgumentsAgainstSchema(input.eventName, descriptor.inputSchema, input.arguments)

    if (
      input.lifecycle === 'ttl' &&
      (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0)
    ) {
      throw new Error('MCP event subscription with ttl lifecycle requires a positive duration (ttlMs)')
    }

    const createdAt = Date.now()
    const expiresAt = input.lifecycle === 'ttl' ? createdAt + Math.trunc(input.ttlMs!) : null
    const debounceMs = Math.min(
      MAX_EVENT_DEBOUNCE_MS,
      Math.max(200, Math.trunc(input.debounceMs ?? DEFAULT_EVENT_DEBOUNCE_MS))
    )

    const supportedDeliveryModes = classifyDesktopEventSupport({ delivery: descriptor.delivery }).supportedModes
    const triggerConfig = McpEventTriggerConfigSchema.parse({
      serverId: identity.id,
      eventName: input.eventName,
      ...(input.arguments ? { arguments: input.arguments } : {}),
      deliveryMode: descriptor.preferredMode,
      supportedDeliveryModes: supportedDeliveryModes.length > 0 ? supportedDeliveryModes : [descriptor.preferredMode],
      lifecycle: input.lifecycle,
      expiresAt,
      debounceMs
    })
    const trigger: ExternalTrigger = {
      kind: 'external',
      driver: MCP_EVENT_TRIGGER_DRIVER,
      config: triggerConfig
    }
    const template: McpEventScheduleTemplate = {
      scope: input.scope,
      agentId: input.agentId,
      sessionId: input.scope === 'session' ? (input.sessionId ?? null) : null,
      serverName: identity.name,
      instruction: input.instruction.trim(),
      reuseSession: input.reuseSession ?? false,
      permissionProfile: input.permissionProfile ?? 'readonly_notify'
    }
    const metadata: McpEventScheduleMetadata = {
      status: 'active',
      lastError: null,
      consecutiveAutoFires: 0,
      serverKey: identity.serverKey,
      cursor: null,
      recentEventIds: [],
      pendingBatch: null
    }

    const record = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.createTx(tx, {
        type: MCP_EVENT_SCHEDULE_TYPE,
        name: `${input.scope}:${input.eventName}:${randomUUID().slice(0, 8)}`,
        trigger,
        jobInputTemplate: template,
        catchUpPolicy: { kind: 'skip-missed' },
        enabled: true,
        metadata
      })
      return projectMcpEventRecord(schedule)!
    })

    this.emitUpdated(record)
    this.startRunner(record)
    return eventRecordToSummary(record)
  }

  public listSubscriptions(filter?: {
    agentId?: string
    sessionId?: string
    status?: McpEventSubscriptionStatus
  }): McpEventSubscriptionSummary[] {
    return mcpAutomationReadService.listEventSubscriptions(filter)
  }

  public pauseSubscription(subscriptionId: string, reason?: string): boolean {
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const meta = readMcpEventScheduleMetadata(schedule)
      if (meta.status === 'completed') return null
      const nextMeta: McpEventScheduleMetadata = {
        ...meta,
        status: 'paused',
        pendingBatch: null,
        ...(reason !== undefined ? { lastError: reason } : {})
      }
      const nextSchedule = jobScheduleService.updateTx(tx, subscriptionId, { enabled: false, metadata: nextMeta })
      return nextSchedule ? projectMcpEventRecord(nextSchedule) : null
    })
    if (!updated) return false
    this.stopRunner(subscriptionId)
    this.clearDebounceTimer(subscriptionId)
    this.emitUpdated(updated)
    return true
  }

  public resumeSubscription(subscriptionId: string): boolean {
    const current = this.findRecord(subscriptionId)
    if (!current || current.status === 'completed') return false
    const identity = this.resolveServerIdentity(current.serverId)
    if (!identity || !identity.isActive) return false

    const resetCheckpoint = identity.serverKey !== current.serverKey
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const tmpl = readMcpEventScheduleTemplate(schedule.jobInputTemplate)
      if (!tmpl) return null
      const meta = readMcpEventScheduleMetadata(schedule)
      const nextMeta: McpEventScheduleMetadata = {
        ...meta,
        status: 'active',
        consecutiveAutoFires: 0,
        lastError: null,
        serverKey: identity.serverKey,
        ...(resetCheckpoint ? { cursor: null, recentEventIds: [], pendingBatch: null } : {})
      }
      const nextSchedule = jobScheduleService.updateTx(tx, subscriptionId, {
        enabled: true,
        jobInputTemplate: { ...tmpl, serverName: identity.name },
        metadata: nextMeta
      })
      return nextSchedule ? projectMcpEventRecord(nextSchedule) : null
    })
    if (!updated) return false
    this.emitUpdated(updated)
    this.startRunner(updated)
    return true
  }

  public deleteSubscription(subscriptionId: string, ownership?: { agentId?: string; sessionId?: string }): boolean {
    const existing = this.findRecord(subscriptionId)
    if (!existing) return false
    if (ownership?.agentId !== undefined && existing.agentId !== ownership.agentId) return false
    if (
      ownership?.sessionId !== undefined &&
      existing.scope === 'session' &&
      existing.sessionId !== ownership.sessionId
    ) {
      return false
    }

    this.stopRunner(subscriptionId)
    this.clearDebounceTimer(subscriptionId)
    const deleted = application.get('DbService').withWriteTx((tx) => {
      agentSessionService.clearTaskScheduleTx(tx, subscriptionId)
      return jobScheduleService.deleteTx(tx, subscriptionId)
    })
    if (deleted) {
      this.emitUpdated({ ...existing, status: 'completed' })
    }
    return deleted
  }

  public killAll(): number {
    const active = this.listAllRecords(true).filter((record) => record.status === 'active')
    let count = 0
    for (const row of active) {
      if (this.pauseSubscription(row.id, 'Paused via global Kill Switch')) count++
    }
    return count
  }

  public recoverActiveSubscriptions(): void {
    if (this.stopping || this.isWriteQuiesced) return
    const activeRows = this.listAllRecords(true).filter((record) => record.status === 'active')

    const now = Date.now()
    for (const row of activeRows) {
      if (this.stopping || this.isWriteQuiesced) return
      if (row.expiresAt !== null && row.expiresAt <= now) {
        this.markCompleted(row.id)
        continue
      }
      const identity = this.resolveServerIdentity(row.serverId)
      if (!identity || !identity.isActive || identity.serverKey !== row.serverKey) {
        this.invalidateForServerChange(row.id, 'MCP server disabled, removed, or reconfigured; subscription paused')
        continue
      }
      if (row.serverId === CHERRY_INTERNAL_EVENTS_SERVER_ID && !cherryInternalEventBus.getDescriptor(row.eventName)) {
        // Provider may have unregistered dynamically; release runner until it re-registers.
        this.stopRunner(row.id)
        continue
      }
      this.startRunner(row)
      if (row.pendingBatch && (row.pendingBatch.events.length > 0 || row.pendingBatch.truncated)) {
        this.scheduleBatchFlush(row.id, 50)
      }
    }
  }

  private resetConsecutiveAutoFiresForSession(sessionId: string): void {
    if (this.stopping || this.isWriteQuiesced) return
    try {
      const updated = application.get('DbService').withWriteTx((tx) => {
        const activeSchedules = jobScheduleService.listAllTx(tx, { type: MCP_EVENT_SCHEDULE_TYPE, enabled: true })
        const reuseMap = agentSessionService.getTaskSessionIdsByScheduleIdsTx(
          tx,
          activeSchedules.map((schedule) => schedule.id)
        )
        const changed: ProjectedMcpEventRecord[] = []
        for (const schedule of activeSchedules) {
          const tmpl = readMcpEventScheduleTemplate(schedule.jobInputTemplate)
          const meta = readMcpEventScheduleMetadata(schedule)
          if (meta.status !== 'active') continue
          if (tmpl?.sessionId !== sessionId && reuseMap.get(schedule.id) !== sessionId) continue
          const nextSchedule = jobScheduleService.updateTx(tx, schedule.id, {
            metadata: { ...meta, consecutiveAutoFires: 0 }
          })
          if (nextSchedule) {
            const projected = projectMcpEventRecord(nextSchedule)
            if (projected) changed.push(projected)
          }
        }
        return changed
      })
      for (const row of updated) this.emitUpdated(row)
    } catch {
      // Ignore interactive turn resets when DB is shutting down or unavailable in isolated tests.
    }
  }

  private scheduleBatchFlush(subscriptionId: string, delayMs: number): void {
    if (this.stopping || this.isWriteQuiesced || this.debounceTimers.has(subscriptionId)) return
    const timer = setTimeout(
      () => {
        this.debounceTimers.delete(subscriptionId)
        if (this.stopping || this.isWriteQuiesced) return
        void this.flushBatch(subscriptionId).catch((error) => {
          logger.error('Failed to flush MCP events batch', { subscriptionId, error })
        })
      },
      Math.max(50, delayMs)
    )
    this.debounceTimers.set(subscriptionId, timer)
  }

  private scheduleExpiryTimer(row: ProjectedMcpEventRecord): void {
    this.clearExpiryTimer(row.id)
    if (row.expiresAt === null || row.status !== 'active' || this.stopping || this.isWriteQuiesced) return
    const remaining = row.expiresAt - Date.now()
    if (remaining <= 0) {
      this.markCompleted(row.id)
      return
    }
    const timer = setTimeout(
      () => {
        this.expiryTimers.delete(row.id)
        if (this.stopping || this.isWriteQuiesced) return
        const latest = this.findRecord(row.id)
        if (!latest || latest.status !== 'active' || latest.expiresAt === null) return
        if (latest.expiresAt <= Date.now()) {
          this.markCompleted(latest.id)
        } else {
          this.scheduleExpiryTimer(latest)
        }
      },
      Math.min(remaining, MAX_TIMEOUT_MS)
    )
    this.expiryTimers.set(row.id, timer)
  }

  private clearExpiryTimer(subscriptionId: string): void {
    const timer = this.expiryTimers.get(subscriptionId)
    if (timer) {
      clearTimeout(timer)
      this.expiryTimers.delete(subscriptionId)
    }
  }

  private clearDebounceTimer(subscriptionId: string): void {
    const timer = this.debounceTimers.get(subscriptionId)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(subscriptionId)
    }
  }

  /** Exposed primarily for deterministic unit testing and internal event injection. */
  public ingestOccurrences(
    subscriptionId: string,
    occurrences: readonly EventOccurrence[],
    opts?: { cursor?: string; truncated?: boolean }
  ): void {
    if (this.stopping || this.isWriteQuiesced) return
    const updated = application
      .get('DbService')
      .withWriteTx((tx) => this.ingestOccurrencesTx(tx, subscriptionId, occurrences, opts))

    if (!updated) return
    const pending = updated.pendingBatch
    if (pending && (pending.events.length > 0 || pending.truncated)) {
      this.scheduleBatchFlush(subscriptionId, updated.debounceMs)
    }
  }

  private ingestOccurrencesTx(
    tx: DbOrTx,
    subscriptionId: string,
    occurrences: readonly EventOccurrence[],
    opts?: { cursor?: string; truncated?: boolean }
  ): ProjectedMcpEventRecord | null {
    const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
    if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
    const meta = readMcpEventScheduleMetadata(schedule)
    if (meta.status !== 'active') return null

    const existingBatch = meta.pendingBatch
    const seen = new Set<string>([...meta.recentEventIds, ...(existingBatch?.events.map((item) => item.eventId) ?? [])])
    const fresh: EventOccurrence[] = []
    for (const evt of occurrences) {
      if (seen.has(evt.eventId)) continue
      seen.add(evt.eventId)
      fresh.push(evt)
    }

    const updatedRecent = [...seen].slice(-RECENT_EVENT_ID_WINDOW)
    const hasNewPayload = fresh.length > 0 || Boolean(opts?.truncated)
    const nextPendingBatch: McpEventPendingBatch | null = hasNewPayload
      ? boundPendingBatch(
          [
            ...(existingBatch?.events ?? []),
            ...fresh.map((evt) => ({
              eventId: evt.eventId,
              timestamp: evt.timestamp,
              ...(evt.data !== undefined ? { data: evt.data } : {})
            }))
          ],
          Boolean(existingBatch?.truncated || opts?.truncated)
        )
      : meta.pendingBatch

    const nextMeta: McpEventScheduleMetadata = {
      ...meta,
      ...(opts?.cursor !== undefined ? { cursor: opts.cursor } : {}),
      recentEventIds: updatedRecent,
      ...(hasNewPayload ? { pendingBatch: nextPendingBatch } : {})
    }

    jobScheduleService.setMetadataTx(tx, subscriptionId, nextMeta, { silent: true })
    return projectMcpEventRecord({ ...schedule, metadata: nextMeta })
  }

  private assertActiveForAdmissionTx(
    tx: DbOrTx,
    subscriptionId: string,
    now: number,
    batchCheck?: { deliveredEventIds: ReadonlySet<string>; deliveredTruncated: boolean }
  ): void {
    const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
    if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) {
      throw new McpEventAdmissionAbortedError()
    }
    const config = parseMcpEventTriggerConfig(schedule.trigger)
    if (!config) throw new McpEventAdmissionAbortedError()
    const meta = readMcpEventScheduleMetadata(schedule)
    if (meta.status !== 'active') throw new McpEventAdmissionAbortedError()
    if (config.expiresAt !== null && config.expiresAt !== undefined && config.expiresAt <= now) {
      throw new McpEventAdmissionAbortedError()
    }
    if (meta.consecutiveAutoFires >= MCP_EVENTS_CIRCUIT_BREAKER_LIMIT) {
      throw new McpEventAdmissionAbortedError()
    }
    if (batchCheck) {
      const batch = meta.pendingBatch
      const stillPending =
        batch !== null &&
        ((batchCheck.deliveredTruncated && batch.truncated) ||
          batch.events.some((evt) => batchCheck.deliveredEventIds.has(evt.eventId)))
      if (!stillPending) {
        throw new McpEventAdmissionAbortedError()
      }
    }
  }

  private commitSuccessfulFireTx(
    tx: DbOrTx,
    subscriptionId: string,
    now: number,
    batchMeta: {
      batchSize: number
      truncated: boolean
      deliveredEventIds: ReadonlySet<string>
      deliveredTruncated: boolean
      targetSessionId: string | null
    }
  ): ProjectedMcpEventRecord | null {
    const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
    if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
    const config = parseMcpEventTriggerConfig(schedule.trigger)
    if (!config) return null
    const meta = readMcpEventScheduleMetadata(schedule)
    if (meta.status !== 'active') return null

    const nextFires = meta.consecutiveAutoFires + 1
    const isOnce = config.lifecycle === 'once'
    const isBreakerTripped = !isOnce && nextFires >= MCP_EVENTS_CIRCUIT_BREAKER_LIMIT
    const nextStatus: McpEventSubscriptionStatus = isOnce ? 'completed' : isBreakerTripped ? 'circuit_open' : 'active'

    let nextPendingBatch: McpEventPendingBatch | null = null
    if (nextStatus === 'active' && meta.pendingBatch) {
      // Preserve occurrences ingested while async dispatch/admission was in flight.
      const remainingEvents = meta.pendingBatch.events.filter((item) => !batchMeta.deliveredEventIds.has(item.eventId))
      const remainingTruncated = meta.pendingBatch.truncated && !batchMeta.deliveredTruncated
      if (remainingEvents.length > 0 || remainingTruncated) {
        nextPendingBatch = { events: remainingEvents, truncated: remainingTruncated }
      }
    }

    const nextMeta: McpEventScheduleMetadata = {
      ...meta,
      consecutiveAutoFires: nextFires,
      status: nextStatus,
      pendingBatch: nextPendingBatch,
      ...(isBreakerTripped
        ? { lastError: `Circuit breaker opened after ${MCP_EVENTS_CIRCUIT_BREAKER_LIMIT} consecutive unattended fires` }
        : {})
    }

    jobScheduleService.updateTx(tx, subscriptionId, {
      enabled: nextStatus === 'active',
      metadata: nextMeta
    })
    jobScheduleService.markFiredTx(tx, subscriptionId, now, null)

    jobService.createTx(tx, {
      type: MCP_EVENT_SCHEDULE_TYPE,
      status: 'completed',
      queue: MCP_EVENT_SCHEDULE_TYPE,
      scheduleId: subscriptionId,
      scheduledAt: now,
      startedAt: now,
      finishedAt: now,
      attempt: 0,
      maxAttempts: 1,
      input: {
        eventName: config.eventName,
        serverId: config.serverId,
        batchSize: batchMeta.batchSize,
        truncated: batchMeta.truncated
      },
      output: batchMeta.targetSessionId ? { sessionId: batchMeta.targetSessionId } : null,
      metadata: batchMeta.targetSessionId ? { sessionId: batchMeta.targetSessionId } : {},
      recovery: 'external'
    })

    const nextSchedule = jobScheduleService.getByIdTx(tx, subscriptionId)
    return nextSchedule ? projectMcpEventRecord(nextSchedule) : null
  }

  private finalizeCommittedFire(committed: ProjectedMcpEventRecord | null): void {
    if (!committed) return
    if (committed.status !== 'active') {
      this.stopRunner(committed.id)
    } else if (
      committed.pendingBatch &&
      (committed.pendingBatch.events.length > 0 || committed.pendingBatch.truncated)
    ) {
      this.scheduleBatchFlush(committed.id, committed.debounceMs)
    }
    this.emitUpdated(committed)
  }

  public async flushBatch(subscriptionId: string): Promise<void> {
    this.clearDebounceTimer(subscriptionId)
    if (this.stopping || this.isWriteQuiesced) return
    return this.inFlightWork.track(
      this.flushLocks.runExclusive(subscriptionId, () => this.runFlushBatch(subscriptionId))
    )
  }

  private async runFlushBatch(subscriptionId: string): Promise<void> {
    this.clearDebounceTimer(subscriptionId)
    if (this.stopping || this.isWriteQuiesced) return

    const row = this.findRecord(subscriptionId)
    if (!row || row.status !== 'active') return

    const batch = row.pendingBatch
    if (!batch || (batch.events.length === 0 && !batch.truncated)) return

    if (row.expiresAt !== null && row.expiresAt <= Date.now()) {
      this.markCompleted(row.id)
      return
    }

    if (row.consecutiveAutoFires >= MCP_EVENTS_CIRCUIT_BREAKER_LIMIT) {
      this.tripCircuitBreaker(row.id)
      return
    }

    const deliveredEventIds = new Set(batch.events.map((evt) => evt.eventId))
    const deliveredTruncated = batch.truncated
    const batchCheck = { deliveredEventIds, deliveredTruncated }
    const readonlyEventTurn = row.permissionProfile === 'readonly_notify'
    const content = frameMcpEventsBatch({
      subscriptionId: row.id,
      scope: row.scope,
      serverId: row.serverId,
      serverName: row.serverName,
      eventName: row.eventName,
      instruction: row.instruction,
      truncated: batch.truncated,
      permissionProfile: row.permissionProfile,
      events: batch.events.map((evt) => ({
        eventId: evt.eventId,
        occurredAt: evt.timestamp ?? new Date().toISOString(),
        data: evt.data
      }))
    })

    if (row.scope === 'session' && row.sessionId) {
      let committed: ProjectedMcpEventRecord | null = null
      try {
        application.get('AgentSessionDeliveryService').accept({
          senderAgentId: row.agentId,
          senderSessionId: row.sessionId,
          receiverSessionId: row.sessionId,
          content,
          replyPolicy: 'none',
          wakeupKind: 'mcp-events',
          autoApproveHeadlessTools: row.permissionProfile === 'elevated',
          ...(readonlyEventTurn ? { readonlyEventTurn: true } : {}),
          permissionModeOverride: this.resolvePermissionModeOverride(row),
          beforePersist: (tx) => {
            this.assertActiveForAdmissionTx(tx, row.id, Date.now(), batchCheck)
          },
          onPersist: (tx) => {
            committed = this.commitSuccessfulFireTx(tx, row.id, Date.now(), {
              batchSize: batch.events.length,
              truncated: batch.truncated,
              deliveredEventIds,
              deliveredTruncated,
              targetSessionId: row.sessionId
            })
          }
        })
      } catch (error) {
        if (error instanceof McpEventAdmissionAbortedError) return
        logger.warn('Failed to deliver MCP events batch; preserving pending batch for retry', {
          subscriptionId,
          error
        })
        this.scheduleBatchFlush(subscriptionId, Math.max(BUSY_RETRY_DELAY_MS, row.debounceMs))
        return
      }

      this.finalizeCommittedFire(committed)
      return
    }

    await this.dispatchStandingTrigger(row, content, {
      batchSize: batch.events.length,
      truncated: batch.truncated,
      deliveredEventIds,
      deliveredTruncated
    })
  }

  private resolvePermissionModeOverride(row: ProjectedMcpEventRecord): 'plan' | 'default' | undefined {
    if (row.permissionProfile !== 'readonly_notify') return undefined
    try {
      const agent = agentService.getAgent(row.agentId)
      if (!agent) return undefined
      const modes = AGENT_RUNTIME_CAPABILITIES[agent.type].permissionModes
      if (modes.some((mode) => mode === 'plan')) return 'plan'
      return modes.some((mode) => mode === 'default') ? 'default' : undefined
    } catch {
      return undefined
    }
  }

  private resolveStandingTargetSessionId(row: ProjectedMcpEventRecord): string | null {
    if (!row.reuseSession) return null
    try {
      const existing = agentSessionService.getByTaskScheduleId(row.id)
      if (!existing || existing.agentId !== row.agentId) return null
      return existing.id
    } catch {
      return null
    }
  }

  private createStandingSession(row: ProjectedMcpEventRecord): string {
    const created = agentSessionService.create(
      {
        agentId: row.agentId,
        name: `${row.serverName}: ${row.eventName}`,
        workspace: { type: 'system' }
      },
      'conversation'
    )
    if (row.reuseSession) {
      application.get('DbService').withWriteTx((tx) => {
        const schedule = jobScheduleService.getByIdTx(tx, row.id)
        if (!schedule) return
        agentSessionService.clearTaskScheduleTx(tx, row.id)
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: created.id,
          taskScheduleId: row.id,
          expectedAgentId: row.agentId
        })
      })
    }
    return created.id
  }

  private async dispatchStandingTrigger(
    row: ProjectedMcpEventRecord,
    content: string,
    batchInfo: {
      batchSize: number
      truncated: boolean
      deliveredEventIds: ReadonlySet<string>
      deliveredTruncated: boolean
    }
  ): Promise<void> {
    let targetSessionId = this.resolveStandingTargetSessionId(row)
    if (!targetSessionId) {
      targetSessionId = this.createStandingSession(row)
    }

    const trustedNotifyChannels = agentChannelService
      .listChannels({ agentId: row.agentId })
      .filter((ch) => ch.isActive)
      .map((ch) => ({ id: ch.id, type: ch.type }))
    const permissionModeOverride = this.resolvePermissionModeOverride(row)
    const readonlyEventTurn = row.permissionProfile === 'readonly_notify'
    const batchCheck = {
      deliveredEventIds: batchInfo.deliveredEventIds,
      deliveredTruncated: batchInfo.deliveredTruncated
    }

    const attemptStart = async (sessionId: string) => {
      let committed: ProjectedMcpEventRecord | null = null
      const started = await startAgentSessionRun({
        sessionId,
        userParts: [{ type: 'text', text: content }],
        listeners: [new McpEventRunListener(row.id)],
        headless: true,
        wakeupKind: 'mcp-events',
        autoApproveHeadlessTools: row.permissionProfile === 'elevated',
        ...(readonlyEventTurn ? { readonlyEventTurn: true } : {}),
        ...(permissionModeOverride ? { permissionModeOverride } : {}),
        trustedNotifyChannels,
        requireIdle: { expectedAgentId: row.agentId },
        beforePersist: (tx) => {
          this.assertActiveForAdmissionTx(tx ?? application.get('DbService').getDb(), row.id, Date.now(), batchCheck)
        },
        onPersist: (tx) => {
          committed = this.commitSuccessfulFireTx(tx, row.id, Date.now(), {
            ...batchInfo,
            targetSessionId: sessionId
          })
        }
      })
      return { started, committed }
    }

    let attempt
    try {
      attempt = await attemptStart(targetSessionId)
      if (attempt.started.mode === 'not-started' && attempt.started.reason === 'session-invalid' && row.reuseSession) {
        application.get('DbService').withWriteTx((tx) => {
          agentSessionService.clearTaskScheduleTx(tx, row.id)
        })
        targetSessionId = this.createStandingSession(row)
        attempt = await attemptStart(targetSessionId)
      }
    } catch (error) {
      if (error instanceof McpEventAdmissionAbortedError) return
      throw error
    }

    if (attempt.started.mode === 'not-started') {
      logger.debug('Standing MCP event trigger skipped because session was not admitted; retaining batch', {
        subscriptionId: row.id,
        reason: attempt.started.reason
      })
      if (attempt.started.reason === 'busy') {
        this.scheduleBatchFlush(row.id, Math.max(BUSY_RETRY_DELAY_MS, row.debounceMs))
      }
      return
    }

    this.finalizeCommittedFire(attempt.committed)
  }

  private startRunner(row: ProjectedMcpEventRecord): void {
    if (this.stopping || this.isWriteQuiesced || this.runners.has(row.id) || row.status !== 'active') return

    this.scheduleExpiryTimer(row)
    if (row.expiresAt !== null && row.expiresAt <= Date.now()) return

    const controller = new AbortController()
    const state: RunnerState = {
      serverId: row.serverId,
      controller,
      lastHeartbeatAt: Date.now()
    }
    this.runners.set(row.id, state)

    if (row.serverId === CHERRY_INTERNAL_EVENTS_SERVER_ID) {
      if (!cherryInternalEventBus.getDescriptor(row.eventName)) {
        this.runners.delete(row.id)
        this.clearExpiryTimer(row.id)
        return
      }
      const args = row.arguments ?? undefined
      if (!cherryInternalEventBus.isDemandDriven(row.eventName)) {
        if (row.cursor === null) {
          const watermark = cherryInternalEventBus.poll(row.eventName)
          if (watermark.cursor !== null) {
            this.updateCursor(row.id, watermark.cursor)
          }
        } else {
          const initial = cherryInternalEventBus.poll(row.eventName, {
            cursor: row.cursor,
            maxEvents: 200
          })
          if (initial.events.length > 0 || initial.truncated) {
            this.ingestOccurrences(row.id, initial.events, {
              ...(initial.cursor !== null ? { cursor: initial.cursor } : {}),
              truncated: initial.truncated
            })
          }
        }
      }
      try {
        state.internalUnsub = cherryInternalEventBus.subscribe(
          row.eventName,
          (entry) => {
            this.ingestOccurrences(row.id, [entry.event], { cursor: String(entry.seq) })
          },
          args
        )
      } catch (error) {
        this.runners.delete(row.id)
        this.clearExpiryTimer(row.id)
        const reason = error instanceof Error ? error.message : String(error)
        logger.warn('Failed to attach internal MCP event subscription; pausing', { subscriptionId: row.id, error })
        this.pauseSubscription(row.id, reason)
      }
      return
    }

    void this.inFlightWork.track(
      this.runExternalLoop(row.id, state).finally(() => {
        this.cleanupStreamRegistration(row.id, state)
        if (this.runners.get(row.id) === state) this.runners.delete(row.id)
      })
    )
  }

  private handlePermanentExternalError(subscriptionId: string, error: unknown, mode: 'stream' | 'poll'): boolean {
    if (!isPermanentEventRpcError(error)) return false
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(`Permanent MCP event ${mode} error; pausing subscription`, { subscriptionId, message })
    this.pauseSubscription(subscriptionId, message)
    return true
  }

  private switchSubscriptionToPoll(subscriptionId: string): boolean {
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const config = parseMcpEventTriggerConfig(schedule.trigger)
      if (!config || config.deliveryMode === 'poll') return null
      const supported = config.supportedDeliveryModes?.length ? config.supportedDeliveryModes : [config.deliveryMode]
      if (!supported.includes('poll')) return null
      const nextSchedule = jobScheduleService.updateTx(tx, subscriptionId, {
        trigger: {
          kind: 'external',
          driver: MCP_EVENT_TRIGGER_DRIVER,
          config: { ...config, deliveryMode: 'poll' }
        }
      })
      return nextSchedule ? projectMcpEventRecord(nextSchedule) : null
    })
    if (!updated) return false
    this.emitUpdated(updated)
    return true
  }

  private async runExternalLoop(subscriptionId: string, state: RunnerState): Promise<void> {
    const runtime = application.get('McpRuntimeService')
    let backoffAttempt = 0
    let pushOpenFailures = 0

    while (!state.controller.signal.aborted && !this.stopping && !this.isWriteQuiesced) {
      const row = this.findRecord(subscriptionId)
      if (!row || row.status !== 'active') return
      if (row.expiresAt !== null && row.expiresAt <= Date.now()) {
        this.markCompleted(row.id)
        return
      }

      if (row.deliveryMode === 'push') {
        const handlePushUnhealthyAttempt = async (reason: unknown, allowPermanentPause: boolean): Promise<boolean> => {
          pushOpenFailures++
          if (
            row.supportedDeliveryModes.includes('poll') &&
            ((allowPermanentPause && isPermanentEventRpcError(reason)) || pushOpenFailures >= 2)
          ) {
            logger.warn('MCP event push stream unavailable; falling back to polling delivery', {
              subscriptionId,
              pushOpenFailures,
              error: reason
            })
            if (this.switchSubscriptionToPoll(subscriptionId)) {
              backoffAttempt = 0
              pushOpenFailures = 0
              return true
            }
          }
          if (allowPermanentPause && this.handlePermanentExternalError(subscriptionId, reason, 'stream')) {
            return false
          }
          const latest = this.findRecord(subscriptionId)
          if (!latest || latest.status !== 'active') return false
          if (latest.expiresAt !== null && latest.expiresAt <= Date.now()) {
            this.markCompleted(latest.id)
            return false
          }
          logger.warn('MCP event stream interrupted; backing off before reconnect', {
            subscriptionId,
            error: reason
          })
          const waitMs = Math.min(1_000 * 2 ** backoffAttempt, STREAM_RECONNECT_MAX_BACKOFF_MS)
          backoffAttempt++
          await delay(waitMs, undefined, { signal: state.controller.signal }).catch(() => undefined)
          return true
        }

        let opened: Awaited<ReturnType<typeof runtime.openEventStream>> | undefined
        let openStartedAt = 0

        try {
          let immediateTermination: { code: number; message: string } | null = null
          try {
            let earlyBuffer: EarlyStreamBuffer | undefined
            let overflowedServer = false
            this.pendingStreamOpens.set(row.serverId, (this.pendingStreamOpens.get(row.serverId) ?? 0) + 1)
            try {
              opened = await runtime.openEventStream(
                row.serverId,
                {
                  name: row.eventName,
                  ...(row.arguments ? { arguments: row.arguments } : {}),
                  ...(row.cursor ? { cursor: row.cursor } : {})
                },
                state.controller.signal
              )
              const streamKey = `${row.serverId}\u0000${opened.streamId}`
              earlyBuffer = this.consumeEarlyStreamBuffer(streamKey)
              overflowedServer = this.earlyOverflowServers.has(row.serverId)
              if (state.controller.signal.aborted || this.stopping || this.isWriteQuiesced) {
                return
              }
              openStartedAt = Date.now()
              state.streamId = opened.streamId
              state.closeStream = opened.close
              state.heartbeatMs = opened.heartbeatMs
              state.lastHeartbeatAt = openStartedAt
              this.streamIndex.set(streamKey, row.id)
            } finally {
              const remaining = (this.pendingStreamOpens.get(row.serverId) ?? 0) - 1
              if (remaining > 0) {
                this.pendingStreamOpens.set(row.serverId, remaining)
              } else {
                this.pendingStreamOpens.delete(row.serverId)
                this.pruneEarlyStreamNotifications(row.serverId)
              }
            }

            const reduction = this.reduceInitialStreamState(opened, earlyBuffer, overflowedServer)
            state.heartbeatMs = reduction.heartbeatMs

            if (
              reduction.events.length > 0 ||
              reduction.truncated ||
              (reduction.cursor !== undefined && reduction.cursor !== row.cursor)
            ) {
              this.ingestOccurrences(row.id, reduction.events, {
                ...(reduction.cursor !== undefined ? { cursor: reduction.cursor } : {}),
                ...(reduction.truncated ? { truncated: true } : {})
              })
            }

            for (const err of reduction.errors) {
              logger.warn('Recoverable MCP event stream error', {
                subscriptionId: row.id,
                code: err.code,
                message: err.message
              })
            }

            if (state.controller.signal.aborted || this.stopping || this.isWriteQuiesced) {
              return
            }

            if (reduction.terminated) {
              immediateTermination = reduction.terminated
            } else {
              const watchdogMs = state.heartbeatMs ? Math.max(state.heartbeatMs * 2.5, 2_000) : 60_000
              const closedReason = await Promise.race([
                this.waitStreamHealthy(state, watchdogMs, row.expiresAt),
                opened.done.then(() => 'terminated' as const)
              ])
              if (closedReason === 'aborted' || this.stopping || this.isWriteQuiesced) return
              if (row.expiresAt !== null && Date.now() >= row.expiresAt) {
                this.markCompleted(row.id)
                return
              }
              if (closedReason === 'terminated' && Date.now() - openStartedAt < STREAM_HEALTHY_MIN_UPTIME_MS) {
                immediateTermination = { code: 0, message: 'Stream terminated immediately after opening' }
              } else {
                backoffAttempt = 0
                pushOpenFailures = 0
              }
            }
          } finally {
            if (opened) {
              this.releaseOpenedStream(row.id, state, opened)
            }
          }

          if (immediateTermination) {
            const shouldContinue = await handlePushUnhealthyAttempt(
              new Error(`MCP event stream terminated immediately: ${immediateTermination.message}`),
              false
            )
            if (!shouldContinue) return
          }
        } catch (error) {
          if (state.controller.signal.aborted || this.stopping || this.isWriteQuiesced) return
          if (openStartedAt > 0 && Date.now() - openStartedAt >= STREAM_HEALTHY_MIN_UPTIME_MS) {
            backoffAttempt = 0
            pushOpenFailures = 0
          }
          const shouldContinue = await handlePushUnhealthyAttempt(error, true)
          if (!shouldContinue) return
        }
        continue
      }

      // Poll delivery: drain `hasMore: true` pages immediately, then honor `nextPollMs` (>= 1,000 ms floor).
      let pollSleepMs = normalizeEventPollMs()
      try {
        let hasMore = true
        while (hasMore && !state.controller.signal.aborted && !this.stopping && !this.isWriteQuiesced) {
          const latest = this.findRecord(subscriptionId)
          if (!latest || latest.status !== 'active') return
          const result = await runtime.pollEvents(
            latest.serverId,
            {
              name: latest.eventName,
              ...(latest.arguments ? { arguments: latest.arguments } : {}),
              ...(latest.cursor ? { cursor: latest.cursor } : {})
            },
            state.controller.signal
          )
          if (state.controller.signal.aborted || this.stopping || this.isWriteQuiesced) return
          pollSleepMs = normalizeEventPollMs(result.nextPollMs)
          if (result.events.length > 0 || result.truncated) {
            this.ingestOccurrences(latest.id, result.events, {
              ...(result.cursor !== null ? { cursor: result.cursor } : {}),
              truncated: result.truncated
            })
          } else if (result.cursor !== null && result.cursor !== latest.cursor) {
            this.updateCursor(latest.id, result.cursor)
          }
          hasMore = Boolean(result.hasMore)
        }
      } catch (error) {
        if (state.controller.signal.aborted || this.stopping || this.isWriteQuiesced) return
        if (this.handlePermanentExternalError(subscriptionId, error, 'poll')) return
        logger.warn('MCP event poll failed; retrying', { subscriptionId, error })
      }
      if (state.controller.signal.aborted || this.stopping || this.isWriteQuiesced) return
      const latestForSleep = this.findRecord(subscriptionId)
      if (!latestForSleep || latestForSleep.status !== 'active') return
      const sleepMs =
        latestForSleep.expiresAt !== null
          ? Math.min(pollSleepMs, Math.max(10, latestForSleep.expiresAt - Date.now()))
          : pollSleepMs
      await delay(sleepMs, undefined, { signal: state.controller.signal }).catch(() => undefined)
    }
  }

  private async waitStreamHealthy(
    state: RunnerState,
    watchdogMs: number,
    expiresAt: number | null
  ): Promise<'stalled' | 'terminated' | 'aborted'> {
    while (!state.controller.signal.aborted) {
      const remainingTtl = expiresAt !== null ? Math.max(10, expiresAt - Date.now()) : Infinity
      const waitMs = Math.min(watchdogMs, remainingTtl)
      const stepAbort = new AbortController()
      let terminated = false
      state.lastHeartbeatReset = () => {
        state.lastHeartbeatAt = Date.now()
        stepAbort.abort('heartbeat')
      }
      const prevStreamId = state.streamId
      try {
        await delay(waitMs, undefined, {
          signal: AbortSignal.any([state.controller.signal, stepAbort.signal])
        })
        if (expiresAt !== null && Date.now() >= expiresAt) return 'terminated'
        if (Date.now() - state.lastHeartbeatAt >= watchdogMs) return 'stalled'
      } catch {
        if (state.controller.signal.aborted) return 'aborted'
        if (state.streamId !== prevStreamId) terminated = true
      } finally {
        state.lastHeartbeatReset = undefined
      }
      if (terminated) return 'terminated'
    }
    return 'aborted'
  }

  private updateCursor(subscriptionId: string, cursor: string): void {
    if (this.stopping || this.isWriteQuiesced) return
    application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return
      const meta = readMcpEventScheduleMetadata(schedule)
      if (meta.cursor === cursor) return
      jobScheduleService.setMetadataTx(tx, subscriptionId, { ...meta, cursor }, { silent: true })
    })
  }

  private handleStreamNotification(serverId: string, notification: McpEventStreamNotification): void {
    if (this.stopping || this.isWriteQuiesced) return
    const streamKey = `${serverId}\u0000${notification.streamId}`
    const subscriptionId = this.streamIndex.get(streamKey)
    if (!subscriptionId) {
      if ((this.pendingStreamOpens.get(serverId) ?? 0) > 0) {
        this.bufferEarlyStreamNotification(serverId, streamKey, notification)
      }
      return
    }
    const state = this.runners.get(subscriptionId)
    if (!state) return

    if (notification.kind === 'active') {
      if (notification.heartbeatMs) state.heartbeatMs = notification.heartbeatMs
      state.lastHeartbeatReset?.()
      if (notification.truncated) {
        this.ingestOccurrences(subscriptionId, [], {
          ...(notification.cursor !== null ? { cursor: notification.cursor } : {}),
          truncated: true
        })
      } else if (notification.cursor !== null) {
        this.updateCursor(subscriptionId, notification.cursor)
      }
      return
    }
    if (notification.kind === 'heartbeat') {
      state.lastHeartbeatReset?.()
      if (notification.cursor) this.updateCursor(subscriptionId, notification.cursor)
      return
    }
    if (notification.kind === 'event') {
      state.lastHeartbeatReset?.()
      const cursor = notification.cursor ?? notification.event.cursor ?? undefined
      this.ingestOccurrences(subscriptionId, [notification.event], {
        ...(cursor ? { cursor } : {})
      })
      return
    }
    if (notification.kind === 'error') {
      state.lastHeartbeatReset?.()
      logger.warn('Recoverable MCP event stream error', {
        subscriptionId,
        code: notification.code,
        message: notification.message
      })
      return
    }
    if (notification.kind === 'terminated') {
      state.closeStream?.()
      state.closeStream = undefined
      this.cleanupStreamRegistration(subscriptionId, state)
      state.streamId = undefined
      state.lastHeartbeatReset?.()
    }
  }

  private handleServerConfigChanged(serverId: string): void {
    if (this.stopping || this.isWriteQuiesced) return
    const activeForServer = this.listAllRecords(true).filter(
      (record) => record.status === 'active' && record.serverId === serverId
    )
    if (activeForServer.length === 0) return

    const identity = this.resolveServerIdentity(serverId)
    for (const row of activeForServer) {
      if (!identity || !identity.isActive || identity.serverKey !== row.serverKey) {
        this.invalidateForServerChange(
          row.id,
          'MCP server was disabled, removed, or reconfigured; subscription paused and cursor cleared'
        )
      }
    }
  }

  private invalidateForServerChange(subscriptionId: string, reason: string): void {
    if (this.stopping || this.isWriteQuiesced) return
    this.stopRunner(subscriptionId)
    this.clearDebounceTimer(subscriptionId)
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const meta = readMcpEventScheduleMetadata(schedule)
      const nextSchedule = jobScheduleService.updateTx(tx, subscriptionId, {
        enabled: false,
        metadata: { ...meta, status: 'paused', lastError: reason, cursor: null, pendingBatch: null }
      })
      return nextSchedule ? projectMcpEventRecord(nextSchedule) : null
    })
    if (updated) this.emitUpdated(updated)
  }

  private tripCircuitBreaker(subscriptionId: string): void {
    if (this.stopping || this.isWriteQuiesced) return
    this.stopRunner(subscriptionId)
    this.clearDebounceTimer(subscriptionId)
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const meta = readMcpEventScheduleMetadata(schedule)
      const nextSchedule = jobScheduleService.updateTx(tx, subscriptionId, {
        enabled: false,
        metadata: {
          ...meta,
          status: 'circuit_open',
          pendingBatch: null,
          lastError: `Circuit breaker opened after ${MCP_EVENTS_CIRCUIT_BREAKER_LIMIT} consecutive unattended fires`
        }
      })
      return nextSchedule ? projectMcpEventRecord(nextSchedule) : null
    })
    if (updated) this.emitUpdated(updated)
  }

  private markCompleted(subscriptionId: string): void {
    if (this.stopping || this.isWriteQuiesced) return
    this.stopRunner(subscriptionId)
    this.clearDebounceTimer(subscriptionId)
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const meta = readMcpEventScheduleMetadata(schedule)
      const nextSchedule = jobScheduleService.updateTx(tx, subscriptionId, {
        enabled: false,
        metadata: { ...meta, status: 'completed', pendingBatch: null }
      })
      return nextSchedule ? projectMcpEventRecord(nextSchedule) : null
    })
    if (updated) this.emitUpdated(updated)
  }

  private stopRunner(subscriptionId: string): void {
    this.clearExpiryTimer(subscriptionId)
    const state = this.runners.get(subscriptionId)
    if (!state) return
    state.internalUnsub?.()
    state.closeStream?.()
    state.closeStream = undefined
    state.controller.abort(new DOMException('Subscription stopped', 'AbortError'))
    this.cleanupStreamRegistration(subscriptionId, state)
    this.runners.delete(subscriptionId)
  }

  private cleanupStreamRegistration(subscriptionId: string, state: RunnerState): void {
    if (!state.streamId) return
    const streamKey = `${state.serverId}\u0000${state.streamId}`
    if (this.streamIndex.get(streamKey) === subscriptionId) {
      this.streamIndex.delete(streamKey)
    }
  }

  private releaseOpenedStream(
    subscriptionId: string,
    state: RunnerState,
    opened: { streamId: string; close: () => void }
  ): void {
    try {
      opened.close()
    } catch {
      // Ignore errors from closing an already closed stream handle.
    }
    const streamKey = `${state.serverId}\u0000${opened.streamId}`
    if (this.streamIndex.get(streamKey) === subscriptionId) {
      this.streamIndex.delete(streamKey)
    }
    if (state.streamId === opened.streamId) {
      state.streamId = undefined
      state.closeStream = undefined
    }
  }

  private bufferEarlyStreamNotification(
    serverId: string,
    streamKey: string,
    notification: McpEventStreamNotification
  ): void {
    let buffer = this.earlyStreamNotifications.get(streamKey)
    if (!buffer) {
      // Associate early buffers strictly with activated stream IDs.
      if (notification.kind !== 'active') return

      const maxStreamsForServer = Math.max(8, (this.pendingStreamOpens.get(serverId) ?? 0) * 4)
      let serverStreams = 0
      for (const entry of this.earlyStreamNotifications.values()) {
        if (entry.serverId === serverId) serverStreams++
      }
      if (serverStreams >= maxStreamsForServer) {
        this.evictOldestEarlyBuffer(serverId)
      }
      if (this.earlyStreamNotifications.size >= MAX_EARLY_STREAMS) {
        this.evictOldestEarlyBuffer()
      }

      buffer = {
        serverId,
        initialActive: notification,
        notifications: [],
        terminated: null,
        truncated: false
      }
      this.earlyStreamNotifications.set(streamKey, buffer)
      return
    }

    if (notification.kind === 'terminated') {
      buffer.terminated ??= notification
      return
    }

    if (
      buffer.notifications.length < MAX_EARLY_NOTIFICATIONS_PER_STREAM &&
      this.totalEarlyNotifications < MAX_TOTAL_EARLY_NOTIFICATIONS
    ) {
      buffer.notifications.push(notification)
      this.totalEarlyNotifications++
      buffer.overflowCursor = undefined
      if (notification.kind === 'active') {
        buffer.overflowHeartbeatMs = undefined
      }
      return
    }

    if (notification.kind === 'event') {
      buffer.truncated = true
    } else if (notification.kind === 'active') {
      if (notification.truncated) buffer.truncated = true
      if (notification.cursor !== null) buffer.overflowCursor = notification.cursor
      buffer.overflowHeartbeatMs = notification.heartbeatMs
    } else if (notification.kind === 'heartbeat') {
      if (notification.cursor) buffer.overflowCursor = notification.cursor
    }
  }

  private evictOldestEarlyBuffer(serverId?: string): void {
    for (const [key, entry] of this.earlyStreamNotifications.entries()) {
      if (serverId !== undefined && entry.serverId !== serverId) continue
      this.totalEarlyNotifications = Math.max(0, this.totalEarlyNotifications - entry.notifications.length)
      this.earlyStreamNotifications.delete(key)
      this.earlyOverflowServers.add(entry.serverId)
      return
    }
  }

  private consumeEarlyStreamBuffer(streamKey: string): EarlyStreamBuffer | undefined {
    const buffer = this.earlyStreamNotifications.get(streamKey)
    if (!buffer) return undefined
    this.earlyStreamNotifications.delete(streamKey)
    this.totalEarlyNotifications = Math.max(0, this.totalEarlyNotifications - buffer.notifications.length)
    return buffer
  }

  private clearEarlyStreamNotifications(): void {
    this.earlyStreamNotifications.clear()
    this.earlyOverflowServers.clear()
    this.totalEarlyNotifications = 0
  }

  private pruneEarlyStreamNotifications(serverId: string): void {
    const prefix = `${serverId}\u0000`
    for (const [key, buffer] of this.earlyStreamNotifications.entries()) {
      if (key.startsWith(prefix)) {
        this.totalEarlyNotifications = Math.max(0, this.totalEarlyNotifications - buffer.notifications.length)
        this.earlyStreamNotifications.delete(key)
      }
    }
    this.earlyOverflowServers.delete(serverId)
  }

  private reduceInitialStreamState(
    opened: { cursor: string | null; truncated: boolean; heartbeatMs: number },
    earlyBuffer: EarlyStreamBuffer | undefined,
    overflowedServer: boolean
  ): {
    cursor: string | undefined
    truncated: boolean
    heartbeatMs: number
    events: EventOccurrence[]
    errors: Array<{ code: number; message: string }>
    terminated: { code: number; message: string } | null
  } {
    let cursor: string | undefined = opened.cursor !== null ? opened.cursor : undefined
    let truncated = Boolean(opened.truncated || earlyBuffer?.truncated || overflowedServer)
    let heartbeatMs = opened.heartbeatMs
    let terminated: { code: number; message: string } | null = null
    const events: EventOccurrence[] = []
    const errors: Array<{ code: number; message: string }> = []

    if (earlyBuffer) {
      if (
        earlyBuffer.initialActive &&
        (earlyBuffer.initialActive.cursor !== opened.cursor ||
          earlyBuffer.initialActive.truncated !== opened.truncated ||
          earlyBuffer.initialActive.heartbeatMs !== opened.heartbeatMs)
      ) {
        heartbeatMs = earlyBuffer.initialActive.heartbeatMs
        if (earlyBuffer.initialActive.truncated) truncated = true
        if (earlyBuffer.initialActive.cursor !== null) cursor = earlyBuffer.initialActive.cursor
      }

      for (const notification of earlyBuffer.notifications) {
        if (notification.kind === 'active') {
          heartbeatMs = notification.heartbeatMs
          if (notification.truncated) truncated = true
          if (notification.cursor !== null) cursor = notification.cursor
        } else if (notification.kind === 'heartbeat') {
          if (notification.cursor) cursor = notification.cursor
        } else if (notification.kind === 'event') {
          events.push(notification.event)
          const evtCursor = notification.cursor ?? notification.event.cursor ?? undefined
          if (evtCursor) cursor = evtCursor
        } else if (notification.kind === 'error') {
          errors.push({ code: notification.code, message: notification.message })
        } else if (notification.kind === 'terminated') {
          terminated = { code: notification.code, message: notification.message }
        }
      }

      if (earlyBuffer.overflowHeartbeatMs !== undefined) {
        heartbeatMs = earlyBuffer.overflowHeartbeatMs
      }
      if (earlyBuffer.overflowCursor !== undefined) {
        cursor = earlyBuffer.overflowCursor
      }
      if (earlyBuffer.terminated) {
        terminated = { code: earlyBuffer.terminated.code, message: earlyBuffer.terminated.message }
      }
    }

    return { cursor, truncated, heartbeatMs, events, errors, terminated }
  }

  private resolveServerIdentity(serverId: string): {
    id: string
    name: string
    serverKey: string
    isActive: boolean
  } | null {
    if (serverId === CHERRY_INTERNAL_EVENTS_SERVER_ID) {
      return {
        id: CHERRY_INTERNAL_EVENTS_SERVER_ID,
        name: CHERRY_INTERNAL_EVENTS_SERVER_NAME,
        serverKey: CHERRY_INTERNAL_EVENTS_SERVER_KEY,
        isActive: true
      }
    }
    try {
      const server = mcpServerService.getById(serverId)
      const identity = application.get('McpRuntimeService').getTaskServerIdentity(serverId)
      if (!identity) return null
      return {
        id: identity.id,
        name: identity.name,
        serverKey: identity.serverKey,
        isActive: server.isActive
      }
    } catch {
      return null
    }
  }

  private listAllRecords(enabledOnly = false): ProjectedMcpEventRecord[] {
    const schedules = jobScheduleService.listAll({
      type: MCP_EVENT_SCHEDULE_TYPE,
      ...(enabledOnly ? { enabled: true } : {})
    })
    const records: ProjectedMcpEventRecord[] = []
    for (const schedule of schedules) {
      const record = projectMcpEventRecord(schedule)
      if (record) records.push(record)
    }
    return records
  }

  private findRecord(subscriptionId: string): ProjectedMcpEventRecord | undefined {
    const schedule = jobScheduleService.getById(subscriptionId)
    if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return undefined
    return projectMcpEventRecord(schedule) ?? undefined
  }

  private emitUpdated(row: ProjectedMcpEventRecord): void {
    mcpAutomationReadService.notifyEventSubscriptionChanged(row.id)
  }
}
