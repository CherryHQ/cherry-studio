import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import {
  type CacheMode,
  type CallToolRequest,
  type CallToolResult,
  Client,
  CLIENT_CAPABILITIES_META_KEY,
  type ClientOptions,
  type ConnectOptions,
  type CreateMessageRequestParamsBase,
  type CreateMessageResult,
  type ElicitRequest,
  type ElicitResult,
  type GetPromptRequest,
  type GetPromptResult,
  LOG_LEVEL_META_KEY,
  isJSONRPCRequest,
  isJSONRPCResponse,
  isInputRequiredResult,
  type InputRequiredResult,
  type Prompt,
  ProtocolError,
  ProtocolErrorCode,
  type ReadResourceRequest,
  type ReadResourceResult,
  type Resource,
  type Root,
  SdkError,
  SdkErrorCode,
  type JsonSchemaValidator,
  type Tool,
  type Transport
} from '@modelcontextprotocol/client'
import { withInputRequired } from '@modelcontextprotocol/client'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import {
  CallToolResultSchema,
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  GetPromptResultSchema,
  ReadResourceResultSchema,
  RequestMetaSchema,
  ResultSchema
} from '@modelcontextprotocol/core'
import { ListSkillsResultSchema, SKILLS_GET_METHOD, SKILLS_LIST_METHOD } from '@modelcontextprotocol/core/ext/skills'

import { validateMcpSkill } from '@main/ai/skills/mcpSkillContent'
import type { McpSkill } from '@shared/types/mcpSkills'

import {
  EVENT_LIST_CHANGED_NOTIFICATION_METHOD,
  type EventDescriptor,
  EventListChangedParamsSchema,
  EVENTS_EXTENSION_ID,
  EventsClientExtension,
  type OpenEventStreamHandle,
  type PollEventsParams,
  type PollEventsResult,
  type StreamEventsParams
} from '../extensions/events'
import {
  clientSupportsTasks,
  type CreateTaskResult,
  type DetailedTask,
  normalizePollIntervalMs,
  TASK_STATUS_NOTIFICATION_METHOD,
  TASKS_EXTENSION_ID,
  TasksClientExtension,
  TaskStatusNotificationParamsSchema
} from '../extensions/tasks'
import type {
  McpCallToolOptions,
  McpCallToolOrTaskResult,
  McpConnection,
  McpConnectionEvents,
  McpInteractionContext,
  McpRequestOptions
} from './McpConnection'
import type { McpForwardMethod, McpForwardOptions, McpForwardResult } from './McpConnection'
import type { McpResourceObservationState } from './McpConnection'
import { ResourceObservations } from './ResourceObservations'

const INTERACTION_TIMEOUT_MS = 10 * 60 * 1000
const HEALTH_CHECK_TIMEOUT_MS = 5_000
const GATEWAY_TASK_STATE_PREFIX = 'cherry-task:'

interface GatewayContinuationRecord {
  method: McpForwardMethod
  toolName: string
  taskId: string
  pollIntervalMs: number
  deadline?: number
  fulfilledKeys: Map<string, string>
  pendingSignatures: Map<string, string>
  callerKey?: string
  expiresAt: number
}
const HEALTH_PING_RESULT_SCHEMA = ResultSchema.extend({
  _meta: RequestMetaSchema.optional()
})
type HealthCatalogMethod = 'listTools' | 'listPrompts' | 'listResources'

interface ActiveInteraction {
  context: McpInteractionContext
  signal: AbortSignal
}

function requireInteractionContext(active: ActiveInteraction | undefined, capability: string): ActiveInteraction {
  if (!active) {
    throw new Error(`MCP ${capability} rejected: no active window/topic interaction context`)
  }
  if (active.signal.aborted) {
    throw active.signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
  }
  return active
}

/**
 * Shared v2 client implementation used by both external and in-process
 * adapters. It is intentionally kept inside the connections directory so
 * Runtime consumers only see the client-instance-neutral McpConnection interface.
 */
export class ClientMcpConnection implements McpConnection {
  private readonly client: Client
  private readonly skills: SkillsClient
  private readonly tasksExtension = new TasksClientExtension()
  private readonly eventsExtension: EventsClientExtension
  private readonly interactionStorage = new AsyncLocalStorage<ActiveInteraction>()
  private readonly closeHooks: Array<() => Promise<void>> = [() => this.client.close()]
  private readonly activeRequests = new Map<ActiveInteraction, AbortController>()
  private closePromise: Promise<void> | undefined
  private healthCatalogMethod: HealthCatalogMethod | undefined
  private readonly resourceObservations: ResourceObservations
  private readonly subscriptionAbort = new AbortController()
  private readonly gatewayContinuations = new Map<string, GatewayContinuationRecord>()
  private activeTaskListenSub: { close: () => Promise<void> } | undefined
  private lastSubscribedTaskIdsKey = ''
  private taskListenGeneration = 0

  constructor(
    clientInfo: { name: string; version: string },
    options: Omit<ClientOptions, 'listChanged' | 'inputRequired'>,
    private readonly events: McpConnectionEvents
  ) {
    this.eventsExtension = new EventsClientExtension((notification) =>
      this.events.eventStreamNotification?.(notification)
    )
    this.client = new Client(clientInfo, {
      ...options,
      extensions: [...(options.extensions ?? []), this.tasksExtension, this.eventsExtension],
      inputRequired: { autoFulfill: true, maxRounds: 10 },
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            events.toolsChanged(error, tools)
          }
        },
        prompts: {
          onChanged: (error, prompts) => events.promptsChanged(error, prompts)
        },
        resources: {
          onChanged: (error, resources) => events.resourcesChanged(error, resources)
        }
      }
    })

    this.skills = new SkillsClient(this.client)
    this.resourceObservations = new ResourceObservations(this.client)
    this.client.setNotificationHandler('notifications/resources/updated', async (notification) => {
      events.resourceUpdated(notification.params.uri)
    })
    this.client.setNotificationHandler(
      TASK_STATUS_NOTIFICATION_METHOD,
      { params: TaskStatusNotificationParamsSchema },
      (params) => {
        events.taskUpdated?.(params)
      }
    )
    this.client.setNotificationHandler(
      EVENT_LIST_CHANGED_NOTIFICATION_METHOD,
      { params: EventListChangedParamsSchema },
      () => {
        events.eventsChanged?.(null)
      }
    )
    this.client.setNotificationHandler('notifications/message', async (notification) => {
      events.log(notification.params.level, notification.params.logger, notification.params.data)
    })

    this.client.setRequestHandler('elicitation/create', async (request, ctx) =>
      this.dispatchElicitation(request, ctx.mcpReq.signal)
    )

    this.client.setRequestHandler('sampling/createMessage', async (request, ctx) =>
      this.dispatchSampling(request.params, ctx.mcpReq.signal)
    )

    this.client.setRequestHandler('roots/list', async (_request, ctx) => this.dispatchRoots(ctx.mcpReq.signal))
  }

  private dispatchElicitation(request: ElicitRequest, requestSignal: AbortSignal): Promise<ElicitResult> {
    const active = requireInteractionContext(this.interactionStorage.getStore(), 'elicitation')
    if (!active.context.requestElicitation) {
      throw new Error('MCP elicitation rejected: no authorization host is available')
    }
    return active.context.requestElicitation(
      request,
      AbortSignal.any([active.signal, requestSignal, AbortSignal.timeout(INTERACTION_TIMEOUT_MS)])
    )
  }

  private dispatchSampling(
    params: CreateMessageRequestParamsBase & { tools?: unknown; toolChoice?: unknown },
    requestSignal: AbortSignal
  ): Promise<CreateMessageResult> {
    const active = requireInteractionContext(this.interactionStorage.getStore(), 'sampling')
    if (!active.context.model || !active.context.sample) {
      throw new Error('MCP sampling rejected: no model or sampling host is available')
    }
    const withoutTools: CreateMessageRequestParamsBase = { ...params }
    Reflect.deleteProperty(withoutTools, 'tools')
    Reflect.deleteProperty(withoutTools, 'toolChoice')
    return active.context.sample(
      withoutTools,
      AbortSignal.any([active.signal, requestSignal, AbortSignal.timeout(INTERACTION_TIMEOUT_MS)])
    )
  }

  private async dispatchRoots(requestSignal: AbortSignal): Promise<{ roots: Root[] }> {
    const active = requireInteractionContext(this.interactionStorage.getStore(), 'roots')
    if (!active.context.roots || !active.context.requestRoots) {
      throw new Error('MCP roots rejected: no precomputed workspace allow-list is available')
    }
    const signal = AbortSignal.any([active.signal, requestSignal, AbortSignal.timeout(INTERACTION_TIMEOUT_MS)])
    if (!(await active.context.requestRoots(active.context.roots, signal))) {
      throw new Error('MCP roots request was declined')
    }
    return { roots: active.context.roots.map((root) => ({ ...root })) }
  }

  public async connect(transport: Transport, options?: ConnectOptions): Promise<void> {
    this.healthCatalogMethod = undefined
    await this.client.connect(transport, options)
    const subscriptions = this.recoverCatalogSubscription()
    this.addCloseHook(() => subscriptions)
    const pending = new Map<string | number, { active: ActiveInteraction; cleanup: () => void }>()
    const send = transport.send.bind(transport)
    const onmessage = transport.onmessage
    transport.send = async (message, sendOptions) => {
      const active = this.interactionStorage.getStore()
      if (active && isJSONRPCRequest(message)) {
        const cleanup = () => {
          pending.delete(message.id)
          active.signal.removeEventListener('abort', cleanup)
        }
        pending.set(message.id, { active, cleanup })
        active.signal.addEventListener('abort', cleanup, { once: true })
        try {
          // SkillsClient.get has no metadata parameter; preserve the active host capabilities on the wire.
          await send(
            message.method === SKILLS_GET_METHOD
              ? { ...message, params: this.paramsWithLogLevel(message.params ?? {}) }
              : message,
            sendOptions
          )
        } catch (error) {
          cleanup()
          throw error
        }
      } else {
        await send(message, sendOptions)
      }
    }
    transport.onmessage = (message, extra) => {
      const request = isJSONRPCResponse(message) && message.id !== undefined ? pending.get(message.id) : undefined
      if (!request) {
        if (isJSONRPCRequest(message) && this.era === 'legacy' && this.activeRequests.size === 1) {
          const active = this.activeRequests.keys().next().value!
          return this.interactionStorage.run(active, () => onmessage?.(message, extra))
        }
        return onmessage?.(message, extra)
      }
      request.cleanup()
      // Stdio delivers responses from its connect-time listener, outside the caller's async context.
      this.interactionStorage.run(request.active, () => onmessage?.(message, extra))
    }
    this.addCloseHook(async () => {
      for (const request of pending.values()) request.cleanup()
    })
  }

  private async recoverCatalogSubscription(): Promise<void> {
    if (this.era !== 'modern') return
    const capabilities = this.serverCapabilities
    const coreFilter = {
      ...(capabilities?.tools?.listChanged ? { toolsListChanged: true } : {}),
      ...(capabilities?.prompts?.listChanged ? { promptsListChanged: true } : {}),
      ...(capabilities?.resources?.listChanged ? { resourcesListChanged: true } : {})
    }
    const filter = {
      ...coreFilter,
      ...(this.supportsEvents ? { eventsListChanged: true } : {})
    }
    if (!Object.keys(filter).length) return
    const signal = this.subscriptionAbort.signal
    let subscription = this.client.autoOpenedSubscription
    if (this.supportsEvents && subscription) {
      // Replace SDK core-only auto-subscription so eventsListChanged is included on healthy servers.
      await subscription.close().catch(() => undefined)
      subscription = undefined
    }
    let useCoreOnly = false
    const cancel = () => {
      void subscription?.close().catch(() => undefined)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      for (let attempt = 0; attempt < 4 && !signal.aborted; attempt++) {
        const activeFilter = useCoreOnly ? coreFilter : filter
        if (!Object.keys(activeFilter).length) return
        try {
          if (!subscription) {
            await delay(Math.min(500 * 2 ** attempt, 2_000), undefined, { signal })
            try {
              subscription = await this.client.listen(activeFilter, {
                signal,
                timeout: 10_000
              })
            } catch (error) {
              if (!useCoreOnly && filter.eventsListChanged && Object.keys(coreFilter).length > 0 && !signal.aborted) {
                useCoreOnly = true
                subscription = await this.client.listen(coreFilter, { signal, timeout: 10_000 })
              } else {
                throw error
              }
            }
            // Re-read after a gap: replay is not guaranteed by subscriptions/listen.
            await Promise.all([
              ...(activeFilter.toolsListChanged
                ? [this.listTools('refresh', signal).then((tools) => this.events.toolsChanged(null, tools))]
                : []),
              ...(activeFilter.promptsListChanged
                ? [this.listPrompts('refresh', signal).then((prompts) => this.events.promptsChanged(null, prompts))]
                : []),
              ...(activeFilter.resourcesListChanged
                ? [
                    this.listResources('refresh', signal).then((resources) =>
                      this.events.resourcesChanged(null, resources)
                    )
                  ]
                : []),
              ...(!useCoreOnly && this.supportsEvents
                ? [this.listEvents({ signal, timeoutMs: 10_000 }).then(() => this.events.eventsChanged?.(null))]
                : [])
            ])
          }
          if ((await subscription.closed) === 'local') return
        } catch {
          if (signal.aborted) return
        } finally {
          await subscription?.close().catch(() => undefined)
          subscription = undefined
        }
      }
      if (!signal.aborted)
        this.events.log(
          'warning',
          'subscriptions',
          'MCP catalog subscription could not be restored; refresh manually or reconnect'
        )
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  public async subscribeTaskNotifications(taskIds: string[], signal?: AbortSignal): Promise<void> {
    const unique = [...new Set(taskIds.filter((id) => id.length > 0))].sort()
    const key = unique.join('\0')
    if (key === this.lastSubscribedTaskIdsKey && this.activeTaskListenSub) return

    const generation = ++this.taskListenGeneration
    const prev = this.activeTaskListenSub
    this.activeTaskListenSub = undefined
    this.lastSubscribedTaskIdsKey = ''
    if (prev) {
      await prev.close().catch(() => undefined)
    }

    if (generation !== this.taskListenGeneration) return
    if (!this.supportsTasks || this.era !== 'modern' || unique.length === 0) return

    const mergedSignal = signal
      ? AbortSignal.any([this.subscriptionAbort.signal, signal])
      : this.subscriptionAbort.signal
    if (mergedSignal.aborted) return
    try {
      const sub = await this.client.listen({ taskIds: unique } as Parameters<Client['listen']>[0], {
        signal: mergedSignal,
        timeout: 10_000
      })
      if (generation !== this.taskListenGeneration || mergedSignal.aborted) {
        await sub.close().catch(() => undefined)
        return
      }
      this.activeTaskListenSub = sub
      this.lastSubscribedTaskIdsKey = key
      void sub.closed
        .finally(() => {
          if (this.activeTaskListenSub === sub) {
            this.activeTaskListenSub = undefined
            this.lastSubscribedTaskIdsKey = ''
          }
        })
        .catch(() => undefined)
    } catch {
      // Polling fallback remains active when task notification filters are unsupported.
    }
  }

  private async withRequestContext<T>(
    options: McpRequestOptions | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const lifetime = new AbortController()
    const signal = AbortSignal.any([
      lifetime.signal,
      ...(options?.signal ? [options.signal] : []),
      AbortSignal.timeout(options?.maxTotalTimeoutMs ?? options?.timeoutMs ?? 60_000)
    ])
    const active = { context: options?.interactionContext ?? {}, signal }
    this.activeRequests.set(active, lifetime)
    try {
      return await this.interactionStorage.run(active, () => run(signal))
    } finally {
      this.activeRequests.delete(active)
      lifetime.abort()
    }
  }

  public addCloseHook(hook: () => Promise<void>): void {
    this.closeHooks.push(hook)
  }

  public getInteractionContext(): McpInteractionContext | undefined {
    return this.interactionStorage.getStore()?.context
  }

  public get era() {
    const era = this.client.getProtocolEra()
    if (!era) throw new Error('MCP client is not connected')
    return era
  }

  public get serverVersion(): string | null {
    return this.client.getServerVersion()?.version ?? null
  }

  public get serverCapabilities() {
    return this.client.getServerCapabilities()
  }

  public get instructions(): string | undefined {
    return this.client.getInstructions()
  }

  public get supportsTasks(): boolean {
    return this.tasksExtension.supported
  }

  public get supportsEvents(): boolean {
    return this.eventsExtension.supported
  }

  private paramsWithLogLevel<T extends { _meta?: Record<string, unknown> }>(params: T): T {
    if (this.era !== 'modern') return params
    const context = this.interactionStorage.getStore()?.context
    return {
      ...params,
      _meta: {
        ...(typeof params._meta === 'object' && params._meta !== null ? params._meta : {}),
        [LOG_LEVEL_META_KEY]: 'info',
        [CLIENT_CAPABILITIES_META_KEY]: {
          ...(context?.requestElicitation ? { elicitation: { form: {}, url: {} } } : {}),
          ...(context?.model && context.sample ? { sampling: {} } : {}),
          ...(context?.roots && context.requestRoots ? { roots: {} } : {}),
          extensions: {
            [TASKS_EXTENSION_ID]: {},
            [EVENTS_EXTENSION_ID]: {}
          }
        }
      }
    }
  }

  public async listEvents(options?: McpRequestOptions): Promise<EventDescriptor[]> {
    if (!this.supportsEvents) return []
    return this.withRequestContext(options, async (signal) => {
      const descriptors: EventDescriptor[] = []
      const cursors = new Set<string>()
      const names = new Set<string>()
      let cursor: string | undefined
      do {
        const result = await this.eventsExtension.listEvents(cursor, this.paramsWithLogLevel({ _meta: {} })._meta, {
          signal,
          timeout: options?.timeoutMs
        })
        for (const descriptor of result.events) {
          if (names.has(descriptor.name)) throw new Error('Duplicate event name in catalog')
          names.add(descriptor.name)
          descriptors.push(descriptor)
        }
        cursor = result.nextCursor
        if (cursor !== undefined && cursors.has(cursor)) throw new Error('Repeated event catalog cursor')
        if (cursor !== undefined) cursors.add(cursor)
      } while (cursor !== undefined)
      return descriptors
    })
  }

  public async pollEvents(params: PollEventsParams, options?: McpRequestOptions): Promise<PollEventsResult> {
    return this.withRequestContext(options, (signal) =>
      this.eventsExtension.pollEvents(params, this.paramsWithLogLevel({ _meta: {} })._meta, {
        signal,
        timeout: options?.timeoutMs
      })
    )
  }

  public async openEventStream(
    params: StreamEventsParams,
    options?: McpRequestOptions
  ): Promise<OpenEventStreamHandle> {
    const signal = options?.signal
      ? AbortSignal.any([this.subscriptionAbort.signal, options.signal])
      : this.subscriptionAbort.signal
    return await this.eventsExtension.openStream(params, this.paramsWithLogLevel({ _meta: {} })._meta, {
      signal,
      timeout: options?.timeoutMs
    })
  }

  private get supportsSkills(): boolean {
    return this.era === 'modern' && !!this.serverCapabilities?.resources && this.skills.supported
  }

  public async listSkills(options?: McpRequestOptions): Promise<McpSkill[]> {
    if (!this.supportsSkills) return []
    return this.withRequestContext(options, async (signal) => {
      const skills: McpSkill[] = []
      const cursors = new Set<string>()
      const uris = new Set<string>()
      let cursor: string | undefined
      do {
        const result = await this.client.request(
          { method: SKILLS_LIST_METHOD, params: this.paramsWithLogLevel({ cursor, _meta: {} }) },
          ListSkillsResultSchema,
          { signal, timeout: options?.timeoutMs }
        )
        for (const skill of result.skills) {
          if (uris.has(skill.uri)) throw new Error('Duplicate skill URI in catalog')
          uris.add(skill.uri)
          skills.push(validateMcpSkill(skill))
        }
        cursor = result.nextCursor
        if (cursor !== undefined && cursors.has(cursor)) throw new Error('Repeated skill catalog cursor')
        if (cursor !== undefined) cursors.add(cursor)
      } while (cursor !== undefined)
      return skills
    })
  }

  public async getSkill(uri: string, options?: McpRequestOptions): Promise<McpSkill> {
    if (!this.supportsSkills) throw new Error('Server does not advertise MCP Skills')
    return this.withRequestContext(options, async (signal) => {
      const { skill } = await this.skills.get(uri, { signal, timeout: options?.timeoutMs })
      if (skill.uri !== uri) throw new Error('Server returned a different skill URI')
      return validateMcpSkill(skill)
    })
  }

  public async listTools(cacheMode: CacheMode = 'use', signal?: AbortSignal): Promise<Tool[]> {
    const { tools } = await this.client.listTools(this.paramsWithLogLevel({}), { cacheMode, signal })
    return tools
  }

  public async callTool(name: string, args: unknown, options: McpCallToolOptions): Promise<CallToolResult> {
    const outcome = await this.callToolOrTask(name, args, options)
    if (outcome.kind === 'complete') return outcome.result
    return this.awaitTaskToCompletion(name, outcome.task, options)
  }

  public async callToolOrTask(
    name: string,
    args: unknown,
    options: McpCallToolOptions
  ): Promise<McpCallToolOrTaskResult> {
    return this.withRequestContext(options, async (signal) => {
      const params: CallToolRequest['params'] = {
        name,
        arguments: (args ?? {}) as Record<string, unknown>
      }
      const requestOptions = {
        signal,
        timeout: options?.timeoutMs,
        resetTimeoutOnProgress: options?.resetTimeoutOnProgress,
        maxTotalTimeout: options?.maxTotalTimeoutMs,
        onprogress: options?.onProgress
          ? (progress: { progress: number; total?: number }) => options.onProgress?.(progress.progress, progress.total)
          : undefined
      }
      if (!this.supportsTasks) {
        return {
          kind: 'complete',
          result: await this.client.callTool(this.paramsWithLogLevel(params), requestOptions)
        }
      }
      const definition = (await this.listTools('use', signal).catch(() => [])).find((t) => t.name === name)
      const outcome = await this.tasksExtension.callToolOrTask(this.paramsWithLogLevel(params), {
        ...requestOptions,
        toolDefinition: definition,
        refreshToolDefinition: () =>
          this.listTools('refresh', signal).then((tools) => tools.find((t) => t.name === name))
      })
      if (outcome.kind === 'complete') {
        await this.validateToolResultOutput(name, outcome.result, signal, definition)
      }
      return outcome
    })
  }

  public async getTask(taskId: string, options?: McpRequestOptions): Promise<DetailedTask> {
    return this.withRequestContext(options, (signal) =>
      this.tasksExtension.getTask(taskId, this.paramsWithLogLevel({ _meta: {} })._meta, {
        signal,
        timeout: options?.timeoutMs
      })
    )
  }

  public async updateTask(
    taskId: string,
    inputResponses: Record<string, unknown>,
    options?: McpRequestOptions
  ): Promise<void> {
    await this.withRequestContext(options, (signal) =>
      this.tasksExtension.updateTask(taskId, inputResponses, this.paramsWithLogLevel({ _meta: {} })._meta, {
        signal,
        timeout: options?.timeoutMs
      })
    )
  }

  public async cancelTask(taskId: string, options?: McpRequestOptions): Promise<void> {
    await this.withRequestContext(options, (signal) =>
      this.tasksExtension.cancelTask(taskId, this.paramsWithLogLevel({ _meta: {} })._meta, {
        signal,
        timeout: options?.timeoutMs
      })
    )
  }

  public async fulfillTaskInputRequests(
    inputRequests: Record<string, unknown>,
    options: McpRequestOptions
  ): Promise<Record<string, unknown>> {
    return this.withRequestContext(
      { ...options, timeoutMs: Math.max(options.timeoutMs, INTERACTION_TIMEOUT_MS), maxTotalTimeoutMs: undefined },
      async (signal) => {
        const responses: Record<string, unknown> = {}
        for (const [key, rawRequest] of Object.entries(inputRequests)) {
          const method = (rawRequest as { method?: unknown } | null)?.method
          if (method === 'elicitation/create') {
            const parsed = ElicitRequestSchema.parse(rawRequest)
            responses[key] = await this.dispatchElicitation(parsed, signal)
          } else if (method === 'sampling/createMessage') {
            const parsed = CreateMessageRequestSchema.parse(rawRequest)
            responses[key] = await this.dispatchSampling(parsed.params, signal)
          } else if (method === 'roots/list') {
            responses[key] = await this.dispatchRoots(signal)
          } else {
            throw new Error(`Unsupported MCP task input request method: ${String(method)}`)
          }
        }
        return responses
      }
    )
  }

  private awaitTaskToCompletion(
    toolName: string,
    initialTask: CreateTaskResult,
    options: McpCallToolOptions,
    toolDefinition?: Tool
  ): Promise<CallToolResult> {
    return this.runTaskToResult(toolName, initialTask, options, toolDefinition, false) as Promise<CallToolResult>
  }

  private async runTaskToResult(
    toolName: string,
    initialTask: CreateTaskResult,
    options: McpCallToolOptions,
    toolDefinition: Tool | undefined,
    bridgeInputRequired: boolean,
    initialFulfilledKeys?: ReadonlyMap<string, string>,
    gatewayBinding?: { method: McpForwardMethod; callerKey?: string }
  ): Promise<CallToolResult | InputRequiredResult> {
    let currentPollIntervalMs = initialTask.pollIntervalMs
    let deadline = initialTask.ttlMs !== null ? Date.now() + initialTask.ttlMs : undefined
    let firstPoll = initialTask.status !== 'input_required'
    const fulfilledKeys = new Map<string, string>(initialFulfilledKeys)
    const pollSignal = AbortSignal.any([this.subscriptionAbort.signal, options.signal])

    try {
      while (true) {
        pollSignal.throwIfAborted()
        if (firstPoll) {
          firstPoll = false
          await delay(normalizePollIntervalMs(currentPollIntervalMs), undefined, { signal: pollSignal })
        }
        if (deadline !== undefined && Date.now() > deadline) {
          throw new Error(`MCP task ${initialTask.taskId} exceeded TTL`)
        }
        const detailed = await this.getTask(initialTask.taskId, {
          signal: pollSignal,
          timeoutMs: options.timeoutMs,
          interactionContext: options.interactionContext
        })
        options.onTaskStatus?.(detailed)
        currentPollIntervalMs = detailed.pollIntervalMs
        if (detailed.ttlMs === null) {
          deadline = undefined
        } else if (detailed.ttlMs !== undefined) {
          const createdAtMs = Date.parse(detailed.createdAt)
          if (Number.isFinite(createdAtMs)) deadline = createdAtMs + detailed.ttlMs
        }

        if (detailed.status === 'input_required') {
          const unfulfilled: Record<string, unknown> = {}
          const unfulfilledSignatures = new Map<string, string>()
          for (const [key, rawRequest] of Object.entries(detailed.inputRequests)) {
            const signature = JSON.stringify(rawRequest)
            if (fulfilledKeys.get(key) === signature) continue
            unfulfilled[key] = rawRequest
            unfulfilledSignatures.set(key, signature)
          }
          if (Object.keys(unfulfilled).length === 0) {
            await delay(normalizePollIntervalMs(currentPollIntervalMs), undefined, { signal: pollSignal })
            continue
          }
          if (bridgeInputRequired) {
            const token = this.mintGatewayContinuation({
              method: gatewayBinding?.method ?? 'tools/call',
              toolName,
              taskId: initialTask.taskId,
              pollIntervalMs: normalizePollIntervalMs(currentPollIntervalMs),
              ...(deadline !== undefined ? { deadline } : {}),
              fulfilledKeys: new Map(fulfilledKeys),
              pendingSignatures: unfulfilledSignatures,
              ...(gatewayBinding?.callerKey !== undefined ? { callerKey: gatewayBinding.callerKey } : {}),
              expiresAt: deadline ?? Date.now() + INTERACTION_TIMEOUT_MS
            })
            return {
              resultType: 'input_required',
              requestState: token,
              inputRequests: unfulfilled as InputRequiredResult['inputRequests']
            }
          }
          const responses = await this.fulfillTaskInputRequests(unfulfilled, { ...options, signal: pollSignal })
          await this.updateTask(initialTask.taskId, responses, {
            signal: pollSignal,
            timeoutMs: options.timeoutMs,
            interactionContext: options.interactionContext
          })
          for (const [key, signature] of unfulfilledSignatures) {
            fulfilledKeys.set(key, signature)
          }
          await delay(normalizePollIntervalMs(currentPollIntervalMs), undefined, { signal: pollSignal })
          continue
        }
        fulfilledKeys.clear()
        if (detailed.status === 'completed') {
          const parsed = CallToolResultSchema.parse(detailed.result)
          await this.validateToolResultOutput(toolName, parsed, pollSignal, toolDefinition)
          return parsed
        }
        if (detailed.status === 'failed') {
          throw new ProtocolError(detailed.error.code, detailed.error.message, detailed.error.data)
        }
        if (detailed.status === 'cancelled') {
          throw new DOMException(detailed.statusMessage ?? 'MCP task was cancelled', 'AbortError')
        }

        await delay(normalizePollIntervalMs(currentPollIntervalMs), undefined, { signal: pollSignal })
      }
    } catch (error) {
      if (options.signal.aborted && !this.subscriptionAbort.signal.aborted) {
        void this.cancelTask(initialTask.taskId, {
          signal: AbortSignal.timeout(5_000),
          timeoutMs: 5_000
        }).catch(() => undefined)
      }
      throw error
    }
  }

  public async validateToolResultOutput(
    name: string,
    result: CallToolResult,
    signal: AbortSignal,
    toolDefinition?: Tool
  ): Promise<void> {
    if (result.isError) return
    const definition = toolDefinition ?? (await this.listTools('use', signal)).find((tool) => tool.name === name)
    if (!definition?.outputSchema) return
    if (result.structuredContent === undefined) {
      throw new Error(`Tool ${name} did not return its declared structured content`)
    }
    const checked = this.outputValidator(definition.outputSchema)(result.structuredContent)
    if (!checked.valid) throw new Error(checked.errorMessage)
  }

  public async listPrompts(cacheMode: CacheMode = 'use', signal?: AbortSignal): Promise<Prompt[]> {
    // The SDK reads the negotiated server capabilities and returns [] when prompts are not advertised.
    const { prompts } = await this.client.listPrompts(this.paramsWithLogLevel({}), { cacheMode, signal })
    return prompts
  }

  // Keyed by schema object: catalog snapshots keep the same object until the tool list changes.
  private readonly outputValidators = new WeakMap<object, JsonSchemaValidator<unknown>>()

  private outputValidator(schema: NonNullable<Tool['outputSchema']>): JsonSchemaValidator<unknown> {
    let validate = this.outputValidators.get(schema)
    if (!validate) {
      validate = new CfWorkerJsonSchemaValidator().getValidator(schema)
      this.outputValidators.set(schema, validate)
    }
    return validate
  }

  public async forwardRequest(
    method: McpForwardMethod,
    params: Record<string, unknown>,
    options: McpForwardOptions
  ): Promise<McpForwardResult> {
    return this.withRequestContext(options, async (signal) => {
      const forwarded = {
        ...params,
        _meta: { ...this.paramsWithLogLevel({ _meta: {} })._meta, [CLIENT_CAPABILITIES_META_KEY]: options.capabilities }
      }
      const requestOptions = {
        signal,
        timeout: options.timeoutMs,
        resetTimeoutOnProgress: options.resetTimeoutOnProgress,
        maxTotalTimeout: options.maxTotalTimeoutMs,
        allowInputRequired: true,
        onprogress: options.onProgress
          ? (progress: { progress: number; total?: number }) => options.onProgress?.(progress.progress, progress.total)
          : undefined
      }
      if (method === 'prompts/get')
        return this.client.request(
          { method, params: forwarded },
          withInputRequired(GetPromptResultSchema),
          requestOptions
        )
      if (method === 'resources/read')
        return this.client.request(
          { method, params: forwarded },
          withInputRequired(ReadResourceResultSchema),
          requestOptions
        )
      const name = String(params.name)
      const definition =
        options.toolDefinition ?? (await this.listTools('use', signal)).find((tool) => tool.name === name)
      const shouldResolveTasks = this.supportsTasks && !clientSupportsTasks(options.capabilities)
      if (shouldResolveTasks) {
        if (typeof params.requestState === 'string' && params.requestState.startsWith(GATEWAY_TASK_STATE_PREFIX)) {
          const hasValidResponses =
            Boolean(params.inputResponses) &&
            typeof params.inputResponses === 'object' &&
            !Array.isArray(params.inputResponses)
          const record = hasValidResponses
            ? this.consumeGatewayContinuation(
                params.requestState,
                (candidate) =>
                  candidate.method === method &&
                  candidate.toolName === name &&
                  candidate.callerKey === options.callerKey
              )
            : undefined
          const now = Date.now()
          if (!record || !hasValidResponses) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid or expired MCP task continuation state')
          }
          const responses = params.inputResponses as Record<string, unknown>
          await this.updateTask(record.taskId, responses, {
            signal,
            timeoutMs: options.timeoutMs
          })
          const nextFulfilledKeys = new Map(record.fulfilledKeys)
          for (const [key, signature] of record.pendingSignatures) {
            if (key in responses) {
              nextFulfilledKeys.set(key, signature)
            }
          }
          const nowIso = new Date().toISOString()
          return this.runTaskToResult(
            name,
            {
              resultType: 'task',
              taskId: record.taskId,
              status: 'working',
              pollIntervalMs: record.pollIntervalMs,
              ttlMs: record.deadline !== undefined ? Math.max(1, record.deadline - now) : null,
              createdAt: nowIso,
              lastUpdatedAt: nowIso
            },
            { ...options, signal },
            definition,
            true,
            nextFulfilledKeys,
            { method, callerKey: options.callerKey }
          )
        }
        const forwardedWithTasks = {
          ...forwarded,
          _meta: {
            ...forwarded._meta,
            [CLIENT_CAPABILITIES_META_KEY]: {
              ...options.capabilities,
              extensions: { ...options.capabilities.extensions, [TASKS_EXTENSION_ID]: {} }
            }
          }
        }
        const outcome = await this.tasksExtension.callToolOrTask(
          { ...forwardedWithTasks, name },
          {
            ...requestOptions,
            allowInputRequired: true,
            toolDefinition: definition,
            refreshToolDefinition: () =>
              this.listTools('refresh', signal).then((tools) => tools.find((t) => t.name === name))
          }
        )
        if (outcome.kind === 'input_required') return outcome.result
        if (outcome.kind === 'task') {
          return this.runTaskToResult(name, outcome.task, { ...options, signal }, definition, true, undefined, {
            method,
            callerKey: options.callerKey
          })
        }
        await this.validateToolResultOutput(name, outcome.result, signal, definition)
        return outcome.result
      }
      // callTool's complete-result validator cannot accept input_required; validate only the final result here.
      const result = await this.client.callTool(
        { ...forwarded, name },
        {
          ...requestOptions,
          toolDefinition: definition ? { ...definition, outputSchema: undefined } : undefined
        }
      )
      if (!isInputRequiredResult(result)) {
        await this.validateToolResultOutput(name, result, signal, definition)
      }
      return result
    })
  }

  public async getPrompt(
    name: string,
    args?: Record<string, string>,
    options?: McpRequestOptions
  ): Promise<GetPromptResult> {
    const params: GetPromptRequest['params'] = { name, arguments: args }
    return this.withRequestContext(options, (signal) =>
      this.client.getPrompt(this.paramsWithLogLevel(params), {
        signal,
        timeout: options?.timeoutMs,
        resetTimeoutOnProgress: options?.resetTimeoutOnProgress,
        maxTotalTimeout: options?.maxTotalTimeoutMs
      })
    )
  }

  public async listResourceTemplates(cacheMode: CacheMode = 'use', signal?: AbortSignal) {
    try {
      const { resourceTemplates } = await this.client.listResourceTemplates(this.paramsWithLogLevel({}), {
        cacheMode,
        signal
      })
      return resourceTemplates
    } catch (error) {
      // Some servers advertise resources but only implement the static catalog.
      if (ProtocolError.isInstance(error) && error.code === ProtocolErrorCode.MethodNotFound) return []
      throw error
    }
  }

  public async listResources(cacheMode: CacheMode = 'use', signal?: AbortSignal): Promise<Resource[]> {
    // The SDK reads the negotiated server capabilities and returns [] when resources are not advertised.
    const { resources } = await this.client.listResources(this.paramsWithLogLevel({}), { cacheMode, signal })
    return resources
  }

  public async readResource(
    uri: string,
    cacheMode: CacheMode = 'use',
    options?: McpRequestOptions
  ): Promise<ReadResourceResult> {
    const params: ReadResourceRequest['params'] = { uri }
    return this.withRequestContext(options, (signal) =>
      this.client.readResource(this.paramsWithLogLevel(params), {
        cacheMode,
        signal,
        timeout: options?.timeoutMs,
        resetTimeoutOnProgress: options?.resetTimeoutOnProgress,
        maxTotalTimeout: options?.maxTotalTimeoutMs
      })
    )
  }

  public async health(): Promise<void> {
    const era = this.era
    const method = this.healthCatalogMethod ?? (era === 'modern' ? 'discover' : 'ping')
    const check = async (selected: 'discover' | 'ping' | HealthCatalogMethod) => {
      if (selected === 'discover') {
        await this.client[selected]({ timeout: HEALTH_CHECK_TIMEOUT_MS })
      } else if (selected === 'ping') {
        await this.client.request({ method: 'ping' }, HEALTH_PING_RESULT_SCHEMA, { timeout: HEALTH_CHECK_TIMEOUT_MS })
      } else {
        await this.client[selected](this.paramsWithLogLevel({}), {
          cacheMode: 'refresh',
          timeout: HEALTH_CHECK_TIMEOUT_MS,
          signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS)
        })
      }
    }
    const details = { era, protocolVersion: this.client.getNegotiatedProtocolVersion(), method }
    try {
      await check(method)
    } catch (error) {
      this.events.log('warning', 'health', { ...details, error })
      const canConfirm =
        !this.healthCatalogMethod &&
        this.client.transport &&
        ((ProtocolError.isInstance(error) && error.code === ProtocolErrorCode.MethodNotFound) ||
          (SdkError.isInstance(error) &&
            (error.code === SdkErrorCode.RequestTimeout ||
              error.code === SdkErrorCode.MethodNotSupportedByProtocolVersion)))
      const capabilities = this.client.getServerCapabilities()
      const confirmation: HealthCatalogMethod | undefined = capabilities?.tools
        ? 'listTools'
        : capabilities?.prompts
          ? 'listPrompts'
          : capabilities?.resources
            ? 'listResources'
            : undefined
      if (!canConfirm || !confirmation) throw error
      try {
        await check(confirmation)
      } catch (confirmationError) {
        this.events.log('warning', 'health', { ...details, confirmation, error: confirmationError })
        throw confirmationError
      }
      this.healthCatalogMethod = confirmation
      this.events.log('info', 'health', { ...details, confirmation, result: 'confirmed' })
      return
    }
    this.events.log('debug', 'health', { ...details, result: 'healthy' })
  }

  public observeResource(uri: string, onState: (state: McpResourceObservationState) => void) {
    return this.resourceObservations.observe(uri, onState)
  }

  private pruneExpiredContinuations(now = Date.now()): void {
    for (const [token, record] of this.gatewayContinuations) {
      if (now > record.expiresAt) {
        this.gatewayContinuations.delete(token)
      }
    }
  }

  private mintGatewayContinuation(record: GatewayContinuationRecord): string {
    this.pruneExpiredContinuations()
    const token = `${GATEWAY_TASK_STATE_PREFIX}${randomBytes(24).toString('base64url')}`
    this.gatewayContinuations.set(token, record)
    return token
  }

  private consumeGatewayContinuation(
    token: string,
    validate: (record: GatewayContinuationRecord) => boolean
  ): GatewayContinuationRecord | undefined {
    this.pruneExpiredContinuations()
    const record = this.gatewayContinuations.get(token)
    if (!record || !validate(record)) {
      return undefined
    }
    this.gatewayContinuations.delete(token)
    return record
  }

  private async closeOnce(): Promise<void> {
    this.subscriptionAbort.abort()
    this.gatewayContinuations.clear()
    this.eventsExtension.closeAll()
    await this.activeTaskListenSub?.close().catch(() => undefined)
    this.activeTaskListenSub = undefined
    for (const lifetime of this.activeRequests.values()) lifetime.abort()
    await this.resourceObservations.close()
    let firstError: unknown
    // Successful cleanup must not run again when a later hook fails.
    for (const hook of this.closeHooks.splice(0)) {
      try {
        await hook()
      } catch (error) {
        this.closeHooks.push(hook)
        firstError ??= error
      }
    }
    if (this.closeHooks.length) throw firstError
  }

  public close(): Promise<void> {
    this.closePromise ??= this.closeOnce().catch((error) => {
      this.closePromise = undefined
      throw error
    })
    return this.closePromise
  }
}
