import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import type { EventSubscription } from '@modelcontextprotocol/client/ext/events'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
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
  awaitEventRequest,
  eventErrorAction,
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
import type { McpServer } from '@shared/data/types/mcpServer'
import { MCP_EVENTS_CIRCUIT_BREAKER_LIMIT } from '@shared/types/mcpEvents'
import type {
  McpEventCatalogItem,
  McpEventPermissionProfile,
  McpEventSubscriptionLifecycle,
  McpEventSubscriptionReasonCode,
  McpEventSubscriptionScope,
  McpEventSubscriptionStatus,
  McpEventSubscriptionSummary
} from '@shared/types/mcpEvents'
import { KeyedMutex } from '@shared/utils/async'
import { isHostedMcpServer } from '@shared/utils/mcp'

import { hostedRegistration } from '../hostedMcp'
import { type HostedAgent, bindHostedAgent, bindHostedMount } from '../hostedMount'
import { stableStringify } from '../tasks/taskFormatting'

export { MCP_EVENTS_CIRCUIT_BREAKER_LIMIT, MCP_EVENT_SCHEDULE_TYPE, type McpEventPendingBatch }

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

export const DEFAULT_EVENT_DEBOUNCE_MS = 3_000
const MAX_EVENT_DEBOUNCE_MS = 10_000
const RECENT_EVENT_ID_WINDOW = 200
const STREAM_RECONNECT_MAX_BACKOFF_MS = 30_000
const MAX_TIMEOUT_MS = 2_147_483_647
const BUSY_RETRY_DELAY_MS = 5_000
const MAX_PENDING_BATCH_EVENTS = 100
const MAX_PENDING_BATCH_BYTES = 128 * 1024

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

type EventOwner = Pick<CreateMcpEventSubscriptionInput, 'agentId' | 'sessionId'>

function eventMount(server: McpServer, owner: EventOwner) {
  try {
    return owner.sessionId
      ? bindHostedMount(server, owner.sessionId, owner.agentId)
      : bindHostedAgent(server, owner.agentId)
  } catch {
    // A persisted watch can outlive its session. Recovery must continue for other owners.
    return
  }
}

function descriptorKey({
  name,
  description,
  inputSchema,
  payloadSchema,
  delivery
}: Pick<McpEventCatalogItem, 'name' | 'description' | 'inputSchema' | 'payloadSchema' | 'delivery'>) {
  return createHash('sha256')
    .update(stableStringify({ name, description, inputSchema, payloadSchema, delivery }))
    .digest('hex')
}

interface RunnerState {
  mount?: HostedAgent
  validated?: boolean
  controller: AbortController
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
 * consumes SDK subscriptions and checkpoints delivery for restart,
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
    this.registerDisposable(
      mcpServerService.onChanged(({ serverId }) => {
        this.handleServerConfigChanged(serverId)
      })
    )
    const catalogs = application.get('McpRuntimeService')?.onCatalogChanged
    if (catalogs)
      this.registerDisposable(
        catalogs(({ serverId, kind }) => {
          if (kind === 'events') this.handleServerConfigChanged(serverId, true)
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
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    for (const timer of this.expiryTimers.values()) clearTimeout(timer)
    this.expiryTimers.clear()
    await this.inFlightWork.drain()
  }

  public async listCatalog(
    serverId?: string,
    signal?: AbortSignal,
    owner?: EventOwner
  ): Promise<McpEventCatalogItem[]> {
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
    const mounts = new Map<string, HostedAgent>()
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
        const mount = isHostedMcpServer(server) && owner ? eventMount(server, owner) : undefined
        if (isHostedMcpServer(server) && !mount) continue
        if (mount) mounts.set(server.id, mount)
        const events = await catalog.listEvents(server.id, signal, mount)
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
    signal?.throwIfAborted()
    return items.filter((item) => !mounts.has(item.serverId) || mounts.get(item.serverId)?.live())
  }

  public async createSubscription(
    input: CreateMcpEventSubscriptionInput,
    signal?: AbortSignal
  ): Promise<McpEventSubscriptionSummary> {
    const identity = this.resolveServerIdentity(input.serverId)
    if (!identity || !identity.isActive) {
      throw new Error(`MCP server unavailable or disabled: ${input.serverId}`)
    }

    const mount = identity.hosted && eventMount(identity.hosted, input)
    if (identity.hosted && (!mount || (input.scope === 'session' && !input.sessionId)))
      throw new Error('Hosted MCP events require an Agent mount')
    const catalog = await this.listCatalog(input.serverId, signal, input)
    signal?.throwIfAborted()
    if (mount && !mount.live()) throw new Error('Hosted MCP mount expired')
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
      lastErrorCode: null,
      consecutiveAutoFires: 0,
      serverKey: identity.serverKey,
      ...(mount && { hostedDescriptor: descriptorKey(descriptor) }),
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

  public pauseSubscription(
    subscriptionId: string,
    reason?: string | { code: McpEventSubscriptionReasonCode }
  ): boolean {
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const meta = readMcpEventScheduleMetadata(schedule)
      if (meta.status !== 'active') return null
      const nextMeta: McpEventScheduleMetadata = {
        ...meta,
        status: 'paused',
        pendingBatch: null,
        lastError: typeof reason === 'string' ? reason : null,
        lastErrorCode: typeof reason === 'object' ? reason.code : null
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
    if (current.expiresAt !== null && current.expiresAt <= Date.now()) return false
    const identity = this.resolveServerIdentity(current.serverId)
    if (!identity || !identity.isActive) return false

    if (
      identity.hosted &&
      (!current.hostedDescriptor || identity.serverKey !== current.serverKey || !eventMount(identity.hosted, current))
    )
      return false
    const resetCheckpoint = identity.serverKey !== current.serverKey
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const tmpl = readMcpEventScheduleTemplate(schedule.jobInputTemplate)
      if (!tmpl) return null
      const meta = readMcpEventScheduleMetadata(schedule)
      if (meta.status === 'completed') return null
      const config = parseMcpEventTriggerConfig(schedule.trigger)
      if (!config) return null
      if (config.expiresAt !== null && config.expiresAt !== undefined && config.expiresAt <= Date.now()) return null
      const nextMeta: McpEventScheduleMetadata = {
        ...meta,
        status: 'active',
        consecutiveAutoFires: 0,
        lastError: null,
        lastErrorCode: null,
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
    const { deleted, affectedSessionIds } = application.get('DbService').withWriteTx((tx) => {
      const linkedSessionIds = agentTaskConversationService.listLinkedSessionIdsTx(tx, subscriptionId)
      const previousBoundSessionId = agentTaskConversationService.getBoundSessionIdTx(tx, subscriptionId)
      const unbound = agentSessionService.clearTaskScheduleTx(tx, subscriptionId)
      const deleted = jobScheduleService.deleteTx(tx, subscriptionId)
      return {
        deleted,
        affectedSessionIds: deleted
          ? linkedSessionIds
          : unbound && previousBoundSessionId
            ? [previousBoundSessionId]
            : []
      }
    })
    if (deleted) {
      this.emitUpdated({ ...existing, status: 'completed' })
    }
    for (const sessionId of affectedSessionIds) {
      agentSessionService.notifySessionUpdated(sessionId, false)
    }
    return deleted
  }

  public killAll(): number {
    const active = this.listAllRecords(true).filter((record) => record.status === 'active')
    let count = 0
    for (const row of active) {
      if (this.pauseSubscription(row.id, { code: 'kill_switch' })) count++
    }
    return count
  }

  public recoverActiveSubscriptions(): void {
    if (application.getExisting('VaultService')?.canAccessSecrets === false) return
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
        this.invalidateForServerChange(row.id)
        continue
      }
      if (row.serverId === CHERRY_INTERNAL_EVENTS_SERVER_ID && !cherryInternalEventBus.getDescriptor(row.eventName)) {
        // Provider may have unregistered dynamically; release runner until it re-registers.
        this.stopRunner(row.id)
        continue
      }
      this.startRunner(row)
      if (
        !row.hostedDescriptor &&
        row.pendingBatch &&
        (row.pendingBatch.events.length > 0 || row.pendingBatch.truncated)
      ) {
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
    const updated = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
      const meta = readMcpEventScheduleMetadata(schedule)
      if (meta.status !== 'active' || (meta.hostedDescriptor && !this.runners.get(subscriptionId)?.validated))
        return null

      const existingBatch = meta.pendingBatch
      const seen = new Set<string>([
        ...meta.recentEventIds,
        ...(existingBatch?.events.map((item) => item.eventId) ?? [])
      ])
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
    })

    if (!updated) return
    const pending = updated.pendingBatch
    if (pending && (pending.events.length > 0 || pending.truncated)) {
      this.scheduleBatchFlush(subscriptionId, updated.debounceMs)
    }
  }

  private assertActiveForAdmissionTx(
    tx: DbOrTx,
    subscriptionId: string,
    now: number,
    batchCheck?: { deliveredEventIds: ReadonlySet<string>; deliveredTruncated: boolean; runner?: RunnerState }
  ): void {
    const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
    if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) {
      throw new McpEventAdmissionAbortedError()
    }
    const config = parseMcpEventTriggerConfig(schedule.trigger)
    if (!config) throw new McpEventAdmissionAbortedError()
    const meta = readMcpEventScheduleMetadata(schedule)
    if (meta.status !== 'active') throw new McpEventAdmissionAbortedError()
    if (
      meta.hostedDescriptor &&
      (!batchCheck?.runner?.validated ||
        this.runners.get(subscriptionId) !== batchCheck.runner ||
        !batchCheck.runner.mount?.live())
    )
      throw new McpEventAdmissionAbortedError()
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
      ...(isBreakerTripped ? { lastError: null, lastErrorCode: 'circuit_breaker' } : {})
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

    const runner = this.runners.get(subscriptionId)
    if (row.hostedDescriptor && (!runner?.validated || !runner.mount?.live())) return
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
    const batchCheck = { deliveredEventIds, deliveredTruncated, runner }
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
      runner,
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
      const previousBoundSessionId = application.get('DbService').withWriteTx((tx) => {
        const schedule = jobScheduleService.getByIdTx(tx, row.id)
        if (!schedule) return undefined
        const previousBoundSessionId = agentTaskConversationService.getBoundSessionIdTx(tx, row.id)
        agentSessionService.clearTaskScheduleTx(tx, row.id)
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: created.id,
          taskScheduleId: row.id,
          expectedAgentId: row.agentId
        })
        return previousBoundSessionId
      })
      if (previousBoundSessionId && previousBoundSessionId !== created.id) {
        agentSessionService.notifySessionUpdated(previousBoundSessionId, false)
      }
    }
    return created.id
  }

  private async dispatchStandingTrigger(
    row: ProjectedMcpEventRecord,
    content: string,
    batchInfo: {
      runner?: RunnerState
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
      runner: batchInfo.runner,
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
        const clearedSessionId = application.get('DbService').withWriteTx((tx) => {
          const previousBoundSessionId = agentTaskConversationService.getBoundSessionIdTx(tx, row.id)
          const cleared = agentSessionService.clearTaskScheduleTx(tx, row.id)
          return cleared ? previousBoundSessionId : undefined
        })
        if (clearedSessionId) {
          agentSessionService.notifySessionUpdated(clearedSessionId, false)
        }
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
    const state: RunnerState = { controller }
    if (row.hostedDescriptor) {
      const server = mcpServerService.getById(row.serverId)
      // Registrations disappear briefly between retiring the old package and publishing its replacement.
      if (!hostedRegistration(server)) return
      const mount = eventMount(server, row)
      if (!mount) return this.invalidateForServerChange(row.id)
      state.mount = mount
      mount.scope.signal.addEventListener(
        'abort',
        () => {
          this.stopRunner(row.id)
          this.clearDebounceTimer(row.id)
          if (!mount.registration.signal.aborted) this.invalidateForServerChange(row.id)
        },
        { once: true, signal: controller.signal }
      )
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
        if (this.runners.get(row.id) === state) this.runners.delete(row.id)
      })
    )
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
    const { signal } = state.controller
    let backoff = 1000
    while (!signal.aborted) {
      const row = this.findRecord(subscriptionId)
      if (!row || row.status !== 'active') return
      try {
        if (state.mount) {
          const catalog = await application.get('McpCatalogService').listEvents(row.serverId, signal, state.mount)
          if (signal.aborted) return
          const descriptor = catalog.find((item) => item.name === row.eventName)
          if (
            !state.mount.live() ||
            !descriptor?.desktopSupport.supported ||
            !descriptor.desktopSupport.supportedModes.includes(row.deliveryMode) ||
            descriptorKey(descriptor) !== row.hostedDescriptor
          ) {
            this.invalidateForServerChange(row.id)
            return
          }
          validateEventArgumentsAgainstSchema(row.eventName, descriptor.inputSchema, row.arguments ?? undefined)
          state.validated = true
          if (row.pendingBatch) this.scheduleBatchFlush(row.id, 50)
        }
        const opening = runtime.subscribeEvents(
          row.serverId,
          {
            name: row.eventName,
            arguments: row.arguments ?? undefined,
            cursor: row.cursor,
            delivery:
              row.deliveryMode === 'push' && row.supportedDeliveryModes.includes('poll') ? undefined : row.deliveryMode,
            onGap: () => {
              if (signal.aborted) return
              this.ingestOccurrences(row.id, [], { truncated: true })
            }
          },
          signal,
          state.mount
        )
        const cancel = (sub: EventSubscription) =>
          sub.cancel().catch((error) => logger.warn('Failed to cancel MCP event subscription', { error }))
        const subscription = await awaitEventRequest(opening, signal, (late) => void cancel(late))
        if (signal.aborted) return await cancel(subscription)
        let cursor = row.cursor
        const checkpoint = () => {
          if (signal.aborted || subscription.cursor === cursor) return
          this.updateCursor(row.id, subscription.cursor)
          cursor = subscription.cursor
        }
        let closing: Promise<void> | undefined
        const stop = () => {
          closing ??= cancel(subscription)
        }
        signal.addEventListener('abort', stop, { once: true })
        // Heartbeats and empty polls can advance the consumed cursor without waking the iterator.
        const idleCheckpoint = setInterval(() => {
          try {
            checkpoint()
          } catch (error) {
            logger.warn('Failed to save MCP event cursor', { subscriptionId, error })
          }
        }, 1_000)
        try {
          if (row.deliveryMode === 'push' && subscription.deliveryMode === 'poll') this.switchSubscriptionToPoll(row.id)
          const iterator = subscription[Symbol.asyncIterator]()
          while (!signal.aborted) {
            // Asking for the next item advances the SDK cursor past the last consumed page.
            const pending = iterator.next()
            checkpoint()
            const item = await pending
            if (item.done || signal.aborted) break
            this.ingestOccurrences(row.id, [item.value])
            backoff = 1_000
          }
        } finally {
          clearInterval(idleCheckpoint)
          signal.removeEventListener('abort', stop)
          stop()
          await closing
          checkpoint()
        }
      } catch (error) {
        if (signal.aborted) return
        const action = eventErrorAction(error)
        if (
          action === 'poll' &&
          row.deliveryMode === 'push' &&
          row.supportedDeliveryModes.includes('poll') &&
          this.switchSubscriptionToPoll(row.id)
        )
          continue
        if (action !== 'retry') {
          this.pauseSubscription(row.id, error instanceof Error ? error.message : String(error))
          return
        }
        logger.warn('MCP event subscription ended; reconnecting', { subscriptionId, error })
      }
      // The SDK retries within a connection. A replacement connection needs a fresh subscription.
      await delay(backoff, undefined, { signal }).catch(() => undefined)
      backoff = Math.min(backoff * 2, STREAM_RECONNECT_MAX_BACKOFF_MS)
    }
  }

  private updateCursor(subscriptionId: string, cursor: string | null): void {
    if (this.stopping || this.isWriteQuiesced) return
    application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, subscriptionId)
      if (!schedule || schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return
      const meta = readMcpEventScheduleMetadata(schedule)
      if (meta.cursor === cursor) return
      jobScheduleService.setMetadataTx(tx, subscriptionId, { ...meta, cursor }, { silent: true })
    })
  }

  private handleServerConfigChanged(serverId: string, catalogChanged = false): void {
    if (application.getExisting('VaultService')?.canAccessSecrets === false) return
    if (this.stopping || this.isWriteQuiesced) return
    const activeForServer = this.listAllRecords(true).filter(
      (record) => record.status === 'active' && record.serverId === serverId
    )
    if (activeForServer.length === 0) return

    const identity = this.resolveServerIdentity(serverId)
    for (const row of activeForServer) {
      if (!identity || !identity.isActive || identity.serverKey !== row.serverKey) {
        this.invalidateForServerChange(row.id)
      } else if (identity.hosted && row.hostedDescriptor) {
        if (catalogChanged) this.stopRunner(row.id)
        this.startRunner(row)
      }
    }
  }

  private invalidateForServerChange(subscriptionId: string): void {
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
          status: 'paused',
          lastError: null,
          lastErrorCode: 'server_changed',
          cursor: null,
          pendingBatch: null
        }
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
          lastError: null,
          lastErrorCode: 'circuit_breaker'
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
    state.controller.abort(new DOMException('Subscription stopped', 'AbortError'))
    this.runners.delete(subscriptionId)
  }

  private resolveServerIdentity(serverId: string): {
    hosted?: McpServer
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
      if (isHostedMcpServer(server))
        return {
          id: server.id,
          name: server.name,
          serverKey: JSON.stringify(['hosted', server.sourcePluginId, server.id]),
          isActive: server.isActive,
          hosted: server
        }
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
