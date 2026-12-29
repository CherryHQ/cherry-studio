import {
  client,
  CreateElicitationRequest,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type ClientRequestContext,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type ResumeSessionRequest,
  type SessionNotification,
  type Stream
} from '@agentclientprotocol/sdk'
import * as z from 'zod'

import type { RuntimeLoginHost } from '@cherrystudio/agent-runtime'
import { isPlainRecord } from '@cherrystudio/agent-runtime/tools'

import type {
  AcpAccountReader,
  AcpBackgroundTask,
  AcpHarnessAdapter,
  AcpNativeTurn,
  AcpModelCatalogReader,
  AcpSubscriptionUsageReader
} from './harness'
import type { AcpClientCallbacks, AcpSessionConfiguration } from './types'
import { readPromptUsage } from './usage'

type WireMessage = Stream['readable'] extends ReadableStream<infer Message> ? Message : never

function readSessionUpdateKind(params: unknown): string | undefined {
  if (!params || typeof params !== 'object' || !('update' in params)) return undefined
  const update = params.update
  if (!update || typeof update !== 'object' || !('sessionUpdate' in update)) return undefined
  return typeof update.sessionUpdate === 'string' ? update.sessionUpdate : undefined
}

export interface AcpForkCapabilities {
  readonly supported: boolean
  readonly kiroMessageId: boolean
  readonly additionalDirectories: boolean
  readonly systemPrompt: boolean
  readonly systemPromptOverride: boolean
}

export interface AcpForkSessionOptions {
  readonly additionalDirectories?: NewSessionRequest['additionalDirectories']
  readonly systemPrompt?: NewSessionRequest['systemPrompt']
  readonly cursorId?: string | null
  readonly meta?: Record<string, unknown> | null
}

export type AcpForkSessionRequest = {
  sessionId: string
  cwd: string
  mcpServers: NewSessionRequest['mcpServers']
  additionalDirectories?: NewSessionRequest['additionalDirectories']
  systemPrompt?: NewSessionRequest['systemPrompt']
  cursorId?: string | null
  _meta?: Record<string, unknown> | null
}

const forkSessionResponseSchema = z.looseObject({
  sessionId: z.string().min(1),
  configOptions: z.unknown().optional(),
  modes: z.unknown().optional(),
  models: z.unknown().optional(),
  _meta: z.record(z.string(), z.unknown()).nullish()
})

const legacyModelsSchema = z.object({
  currentModelId: z.string(),
  availableModels: z.array(
    z.object({
      modelId: z.string(),
      name: z.string(),
      description: z.string().nullish().catch(undefined),
      _meta: z.record(z.string(), z.unknown()).nullish().catch(undefined)
    })
  )
})

export interface AcpClientOptions {
  clientInfo: NonNullable<InitializeRequest['clientInfo']>
  authCapabilities?: NonNullable<InitializeRequest['clientCapabilities']>['auth']
  sessionCapabilities?: NonNullable<InitializeRequest['clientCapabilities']>['session'] & {
    cursors?: Record<string, unknown>
  }
  planCapabilities?: NonNullable<InitializeRequest['clientCapabilities']>['plan']
  subagentCapabilities?: NonNullable<InitializeRequest['clientCapabilities']>['subagents']
  /** Reject unsolicited host writes and terminal creation when the host advertises read-only access. */
  denyMutation?(sessionId: string): Error
  callbacks: AcpClientCallbacks
  confirmLoginInBrowser?: RuntimeLoginHost['confirmBrowser']
  update(notification: SessionNotification): void
  nativeTurn?(event: AcpNativeTurn): void
  backgroundTasks?(sessionId: string, tasks: readonly AcpBackgroundTask[]): void
  harness?: AcpHarnessAdapter
}

/** One reader for the supplied stream. Live notifications and prompt responses are delivered without retaining history. */
export function connectAcpClient(stream: Stream, options: AcpClientOptions) {
  const { callbacks, confirmLoginInBrowser, harness, denyMutation } = options
  let authenticating = false
  const orderedNotifications = new Map<string, (params: unknown) => void>()
  const orderedSessionUpdates = new Map<string, (params: unknown) => void>()
  const app = client({ name: options.clientInfo.name })
    .onNotification(methods.client.session.update, ({ params }) => {
      options.update(params)
    })
    .onNotification(methods.client.elicitation.complete, ({ params }) => {
      callbacks.elicitationComplete?.(params)
    })
    .onRequest(
      methods.client.session.requestPermission,
      ({ params, signal }) => callbacks.permission?.(params, { signal }) ?? { outcome: { outcome: 'cancelled' } }
    )

  function callback<P, R>(run: (params: P, context: { signal: AbortSignal }) => Promise<R>) {
    return ({ params, signal }: ClientRequestContext<P>) => run(params, { signal })
  }
  function mutation<P extends { sessionId: string }, R>(
    run: (params: P, context: { signal: AbortSignal }) => Promise<R>
  ) {
    return ({ params, signal }: ClientRequestContext<P>) => {
      if (denyMutation) throw denyMutation(params.sessionId)
      return run(params, { signal })
    }
  }
  if (callbacks.elicitation || callbacks.urlElicitation || confirmLoginInBrowser) {
    app.onRequest(methods.client.elicitation.create, async ({ params, signal }) => {
      if (CreateElicitationRequest.isUrl(params)) {
        if ('sessionId' in params) {
          if (callbacks.urlElicitation) return callbacks.urlElicitation(params, { signal })
          if (confirmLoginInBrowser) {
            const action = await confirmLoginInBrowser({ url: params.url, message: params.message }, signal)
            return { action }
          }
          throw RequestError.invalidParams('Session-scoped URL elicitation is not supported')
        }
        if (!confirmLoginInBrowser || !authenticating || !('requestId' in params))
          throw RequestError.invalidParams('URL elicitation requires an active login request')
        const action = await confirmLoginInBrowser({ url: params.url, message: params.message }, signal)
        return { action }
      }
      if (callbacks.elicitation && CreateElicitationRequest.isForm(params))
        return callbacks.elicitation(params, { signal })
      throw RequestError.invalidParams('Unsupported elicitation mode')
    })
  }
  if (callbacks.readTextFile) app.onRequest(methods.client.fs.readTextFile, callback(callbacks.readTextFile))
  if (callbacks.writeTextFile) app.onRequest(methods.client.fs.writeTextFile, mutation(callbacks.writeTextFile))
  if (callbacks.terminal) {
    app.onRequest(methods.client.terminal.create, mutation(callbacks.terminal.create))
    app.onRequest(methods.client.terminal.output, callback(callbacks.terminal.output))
    app.onRequest(methods.client.terminal.waitForExit, callback(callbacks.terminal.waitForExit))
    app.onRequest(methods.client.terminal.kill, callback(callbacks.terminal.kill))
    app.onRequest(methods.client.terminal.release, callback(callbacks.terminal.release))
  }
  harness?.registerRequests?.((method, schema, handle) => {
    app.onRequest(method, schema, ({ params, signal }) => handle(params, signal))
  })
  const beginPromptUsage = harness?.registerProtocol?.({
    nativeTurn: (event) => options.nativeTurn?.(event),
    backgroundTasks: (sessionId, tasks) => options.backgroundTasks?.(sessionId, tasks),
    emitUpdate: (notification) => options.update(notification),
    onNotification: (method, schema, handle) => {
      orderedNotifications.set(method, (params) => handle(schema.parse(params)))
    },
    onSessionUpdate: (kind, schema, handle) => {
      orderedSessionUpdates.set(kind, (params) => handle(schema.parse(params)))
    }
  })
  for (const [method, receive] of orderedNotifications) {
    app.onNotification(
      method,
      (params) => params,
      ({ params }) => receive(params)
    )
  }
  const orderedSessionUpdateMethod =
    orderedSessionUpdates.size > 0 ? `_cherry/ordered_session_update/${crypto.randomUUID()}` : undefined
  if (orderedSessionUpdateMethod) {
    app.onNotification(
      orderedSessionUpdateMethod,
      (params) => params,
      ({ params }) => {
        const updateKind = readSessionUpdateKind(params)
        const receive = updateKind !== undefined ? orderedSessionUpdates.get(updateKind) : undefined
        receive?.(params)
      }
    )
  }
  const fields = harness?.toolFields
  // Stable @agentclientprotocol/sdk strips unstable sessionCapabilities.fork and cursor_update; inspect raw wire frames.
  const rawForkCaps = {
    supported: false,
    kiroMessageId: false,
    additionalDirectories: false,
    systemPrompt: false,
    systemPromptOverride: false
  }
  type TrackedCursor = { anchorType?: string; anchorPosition?: string; forkable: boolean }
  const cursorsBySession = new Map<string, Map<string, TrackedCursor>>()
  const turnCursorIds = new Map<string, string[]>()
  const readable = stream.readable.pipeThrough(
    new TransformStream<WireMessage, WireMessage>({
      transform(message, controller) {
        if (
          message &&
          typeof message === 'object' &&
          'result' in message &&
          isPlainRecord(message.result) &&
          isPlainRecord(message.result.agentCapabilities)
        ) {
          const caps = message.result.agentCapabilities
          const sessionCaps = isPlainRecord(caps.sessionCapabilities)
            ? caps.sessionCapabilities
            : isPlainRecord(caps.session_capabilities)
              ? caps.session_capabilities
              : undefined
          if (sessionCaps) {
            if ('fork' in sessionCaps && sessionCaps.fork != null) {
              rawForkCaps.supported = true
              if (isPlainRecord(sessionCaps.fork)) {
                const forkMeta = isPlainRecord(sessionCaps.fork._meta) ? sessionCaps.fork._meta : undefined
                const kiroMeta = forkMeta && isPlainRecord(forkMeta.kiro) ? forkMeta.kiro : undefined
                if (kiroMeta?.messageId === true) rawForkCaps.kiroMessageId = true
              }
            }
            if ('additionalDirectories' in sessionCaps && sessionCaps.additionalDirectories != null) {
              rawForkCaps.additionalDirectories = true
            }
            if ('systemPrompt' in sessionCaps && sessionCaps.systemPrompt != null) {
              rawForkCaps.systemPrompt = true
              if (
                isPlainRecord(sessionCaps.systemPrompt) &&
                isPlainRecord(sessionCaps.systemPrompt.mode) &&
                sessionCaps.systemPrompt.mode.override != null
              ) {
                rawForkCaps.systemPromptOverride = true
              }
            }
          }
        }
        if (message && typeof message === 'object' && 'method' in message && !('id' in message)) {
          if (orderedSessionUpdateMethod && message.method === orderedSessionUpdateMethod) return
          if (message.method === methods.client.session.update) {
            const updateKind = readSessionUpdateKind('params' in message ? message.params : undefined)
            if (
              updateKind === 'cursor_update' &&
              'params' in message &&
              isPlainRecord(message.params) &&
              typeof message.params.sessionId === 'string' &&
              isPlainRecord(message.params.update)
            ) {
              const sessionId = message.params.sessionId
              const update = message.params.update
              const cursorId =
                typeof update.cursorId === 'string' && update.cursorId.length > 0 ? update.cursorId : undefined
              if (cursorId) {
                let sessionCursors = cursorsBySession.get(sessionId)
                if (!sessionCursors) {
                  sessionCursors = new Map()
                  cursorsBySession.set(sessionId, sessionCursors)
                }
                const entry = sessionCursors.get(cursorId) ?? { forkable: false }
                if (isPlainRecord(update.anchor)) {
                  if (typeof update.anchor.type === 'string') entry.anchorType = update.anchor.type
                  if (typeof update.anchor.position === 'string') entry.anchorPosition = update.anchor.position
                }
                if ('capabilities' in update) {
                  if (update.capabilities === null) {
                    entry.forkable = false
                  } else if (isPlainRecord(update.capabilities)) {
                    entry.forkable = 'fork' in update.capabilities && update.capabilities.fork != null
                  }
                }
                sessionCursors.set(cursorId, entry)
                const turnIds = turnCursorIds.get(sessionId)
                if (turnIds) {
                  const existingIdx = turnIds.indexOf(cursorId)
                  if (existingIdx >= 0) turnIds.splice(existingIdx, 1)
                  turnIds.push(cursorId)
                }
              }
              if (!orderedSessionUpdates.has('cursor_update')) return
            }
            if (
              fields &&
              (updateKind === 'tool_call' || updateKind === 'tool_call_update') &&
              'params' in message &&
              isPlainRecord(message.params) &&
              isPlainRecord(message.params.update)
            ) {
              const update = message.params.update
              if (fields.input && update.rawInput == null && fields.input in update)
                update.rawInput = update[fields.input]
              if (fields.output && update.rawOutput == null && fields.output in update)
                update.rawOutput = update[fields.output]
            }
            if (orderedSessionUpdateMethod && updateKind !== undefined && orderedSessionUpdates.has(updateKind)) {
              // Route non-standard session updates through SDK notification dispatch to preserve
              // wire order and isolate schema validation errors without a flush counter.
              controller.enqueue({ ...message, method: orderedSessionUpdateMethod })
              return
            }
          }
        }
        controller.enqueue(message)
      }
    })
  )
  const connection = app.connect({ readable, writable: stream.writable })
  const { agent } = connection
  const requestOptions = (signal?: AbortSignal) => (signal ? { cancellationSignal: signal } : undefined)
  async function sendPrompt(
    sessionId: string,
    prompt: PromptRequest['prompt'],
    metadata?: PromptRequest['_meta'],
    signal?: AbortSignal
  ) {
    turnCursorIds.set(sessionId, [])
    const usage = beginPromptUsage?.(sessionId)
    try {
      const promptMeta = usage?.metadata ? { ...metadata, ...usage.metadata } : metadata
      const response = await agent.request(
        methods.agent.session.prompt,
        {
          sessionId,
          prompt,
          ...(promptMeta !== undefined && { _meta: promptMeta })
        },
        requestOptions(signal)
      )
      const observedUsage = usage?.read(response)
      return { response, usage: readPromptUsage(response) ?? observedUsage }
    } finally {
      usage?.release()
    }
  }
  return {
    signal: connection.signal,
    close: (reason?: Error) => connection.close(reason),
    async initialize(signal?: AbortSignal) {
      const response = await agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: options.clientInfo,
          clientCapabilities: {
            fs: { readTextFile: !!callbacks.readTextFile, writeTextFile: !!callbacks.writeTextFile && !denyMutation },
            terminal: !!callbacks.terminal && !denyMutation,
            ...(options.authCapabilities && { auth: options.authCapabilities }),
            ...((callbacks.elicitation || callbacks.urlElicitation || confirmLoginInBrowser) && {
              elicitation: {
                ...(callbacks.elicitation && { form: {} }),
                ...((callbacks.urlElicitation || confirmLoginInBrowser) && { url: {} })
              }
            }),
            ...(options.sessionCapabilities && { session: options.sessionCapabilities }),
            ...(options.planCapabilities && { plan: options.planCapabilities }),
            ...(options.subagentCapabilities && { subagents: options.subagentCapabilities })
          }
        },
        requestOptions(signal)
      )
      if (response.protocolVersion !== PROTOCOL_VERSION)
        throw new Error(`Unsupported ACP protocol version: ${response.protocolVersion}`)
      const capabilities = response.agentCapabilities
      const forkCapabilities: AcpForkCapabilities = Object.freeze({
        supported: rawForkCaps.supported,
        kiroMessageId: rawForkCaps.kiroMessageId,
        additionalDirectories:
          rawForkCaps.additionalDirectories || capabilities?.sessionCapabilities?.additionalDirectories != null,
        systemPrompt: rawForkCaps.systemPrompt || capabilities?.sessionCapabilities?.systemPrompt != null,
        systemPromptOverride:
          rawForkCaps.systemPromptOverride || capabilities?.sessionCapabilities?.systemPrompt?.mode?.override != null
      })
      function readForkCursor(sessionId: string): string | undefined {
        const turnIds = turnCursorIds.get(sessionId)
        const sessionCursors = cursorsBySession.get(sessionId)
        if (!turnIds?.length || !sessionCursors) return undefined
        for (let i = turnIds.length - 1; i >= 0; i--) {
          const cursorId = turnIds[i]
          const entry = sessionCursors.get(cursorId)
          // Forking at a cursor keeps history before it; require a post-assistant anchor.
          if (entry?.forkable && entry.anchorPosition === 'after' && entry.anchorType !== 'user_message') {
            return cursorId
          }
        }
        return undefined
      }
      function bindSession(
        id: string,
        configuration: LoadSessionResponse,
        cwd?: string,
        newSessionMetadata?: NewSessionResponse['_meta']
      ) {
        const legacyModelState = 'models' in configuration ? configuration.models : undefined
        const models = legacyModelsSchema.safeParse(legacyModelState)
        return {
          id,
          prompt: (prompt: PromptRequest['prompt'], metadata?: PromptRequest['_meta'], signal?: AbortSignal) =>
            sendPrompt(id, prompt, metadata, signal),
          cancel: () => agent.notify(methods.agent.session.cancel, { sessionId: id }),
          cancelSession: (targetSessionId: string) =>
            agent.notify(methods.agent.session.cancel, { sessionId: targetSessionId }),
          close: capabilities?.sessionCapabilities?.close
            ? (signal?: AbortSignal) =>
                agent.request(methods.agent.session.close, { sessionId: id }, requestOptions(signal))
            : undefined,
          setMode: (modeId: string, signal?: AbortSignal) =>
            agent.request(methods.agent.session.setMode, { sessionId: id, modeId }, requestOptions(signal)),
          setConfigOption: (configId: string, value: string | boolean, signal?: AbortSignal) =>
            agent.request(
              methods.agent.session.setConfigOption,
              {
                sessionId: id,
                configId,
                ...(typeof value === 'boolean' ? { type: 'boolean', value } : { value })
              },
              requestOptions(signal)
            ),
          readForkCursor: () => readForkCursor(id),
          legacyModels: models.success
            ? {
                ...models.data,
                select: (modelId: string, signal?: AbortSignal) =>
                  agent.request('session/set_model', { sessionId: id, modelId }, requestOptions(signal))
              }
            : undefined,
          bindHarness: (currentModel: () => string | undefined) =>
            harness?.bind?.({
              agent,
              agentInfo: response.agentInfo,
              agentCapabilities: capabilities,
              forkCapabilities,
              initializeMetadata: response._meta,
              sessionId: id,
              cwd,
              newSessionMetadata,
              legacyModelState: configuration.configOptions?.length ? undefined : legacyModelState,
              emitUpdate: (notification) => options.update(notification),
              nativeTurn: (event) => options.nativeTurn?.(event),
              backgroundTasks: (tasks) => options.backgroundTasks?.(id, tasks),
              currentModel
            })
        }
      }
      return {
        response,
        forkCapabilities,
        readAccount: (read: AcpAccountReader, launch: Parameters<AcpAccountReader>[2]) => read(agent, response, launch),
        readModelCatalog: (read: AcpModelCatalogReader) => read(agent, response),
        readSubscriptionUsage: (read: AcpSubscriptionUsageReader, target: Parameters<AcpSubscriptionUsageReader>[2]) =>
          read(agent, response, target),
        async authenticate(methodId: string, signal?: AbortSignal) {
          if (authenticating) throw new Error('ACP authentication is already running')
          authenticating = true
          try {
            await agent.request(methods.agent.authenticate, { methodId }, requestOptions(signal))
          } finally {
            authenticating = false
          }
        },
        logout: capabilities?.auth?.logout
          ? async (signal?: AbortSignal) => {
              await agent.request(methods.agent.logout, {}, requestOptions(signal))
            }
          : undefined,
        async create(config: NewSessionRequest, signal?: AbortSignal) {
          const configuration = await agent.request(methods.agent.session.new, config, requestOptions(signal))
          if (typeof configuration.sessionId !== 'string' || configuration.sessionId.length === 0)
            throw new Error('Agent returned an empty ACP session ID')
          return {
            configuration,
            session: bindSession(configuration.sessionId, configuration, config.cwd, configuration._meta)
          }
        },
        load: capabilities?.loadSession
          ? async (config: LoadSessionRequest, signal?: AbortSignal) => {
              const configuration = await agent.request(methods.agent.session.load, config, requestOptions(signal))
              return { configuration, session: bindSession(config.sessionId, configuration, config.cwd) }
            }
          : undefined,
        resume: capabilities?.sessionCapabilities?.resume
          ? async (config: ResumeSessionRequest, signal?: AbortSignal) => {
              const configuration = await agent.request(methods.agent.session.resume, config, requestOptions(signal))
              return { configuration, session: bindSession(config.sessionId, configuration, config.cwd) }
            }
          : undefined,
        fork: forkCapabilities.supported
          ? async (config: AcpForkSessionRequest, signal?: AbortSignal) => {
              const kiroMeta =
                isPlainRecord(config._meta) && isPlainRecord(config._meta.kiro) ? config._meta.kiro : undefined
              if (kiroMeta && typeof kiroMeta.messageId === 'string' && !forkCapabilities.kiroMessageId) {
                throw RequestError.invalidParams('Agent does not advertise Kiro messageId fork support')
              }
              const payload: AcpForkSessionRequest = {
                sessionId: config.sessionId,
                cwd: config.cwd,
                mcpServers: config.mcpServers,
                ...(config.additionalDirectories?.length &&
                  forkCapabilities.additionalDirectories && {
                    additionalDirectories: config.additionalDirectories
                  }),
                ...(config.systemPrompt &&
                  forkCapabilities.systemPrompt &&
                  (config.systemPrompt.mode !== 'override' || forkCapabilities.systemPromptOverride) && {
                    systemPrompt: config.systemPrompt
                  }),
                ...(config.cursorId ? { cursorId: config.cursorId } : {}),
                ...(config._meta ? { _meta: config._meta } : {})
              }
              const raw = await agent.request('session/fork', payload, requestOptions(signal))
              const parsed = forkSessionResponseSchema.safeParse(raw)
              if (!parsed.success) throw new Error('Agent returned an invalid ACP session/fork response')
              const configuration = parsed.data as LoadSessionResponse & {
                sessionId: string
                _meta?: NewSessionResponse['_meta']
              }
              return {
                configuration,
                session: bindSession(configuration.sessionId, configuration, config.cwd, configuration._meta)
              }
            }
          : undefined
      }
    }
  }
}

export type AcpClient = ReturnType<typeof connectAcpClient>
export type AcpAgent = Awaited<ReturnType<AcpClient['initialize']>>
export type AcpSession = Awaited<ReturnType<AcpAgent['create']>>['session']

export function acpEffortOption(options: AcpSessionConfiguration['configOptions']) {
  return (
    options?.find((option) => option.type === 'select' && option.category === 'thought_level') ??
    options?.find(
      ({ type, category, id }) =>
        type === 'select' &&
        (category === 'thinking' ||
          category === 'effort' ||
          (category == null && ['thought_level', 'reasoning_effort', 'effort'].includes(id)))
    )
  )
}

export function acpModelCatalog(options: AcpSessionConfiguration['configOptions'], legacy: AcpSession['legacyModels']) {
  const model =
    options?.find((option) => option.type === 'select' && option.category === 'model') ??
    options?.find((option) => option.type === 'select' && option.category == null && option.id === 'model')
  if (model?.type === 'select') {
    return {
      configId: model.id,
      activeModel: { id: model.currentValue },
      models: model.options
        .flatMap((option) => ('group' in option ? option.options : [option]))
        .map(({ value, name, description, _meta }) => ({
          id: value,
          name,
          ...(description != null && { description }),
          ...(_meta != null && { _meta })
        }))
    }
  }
  return {
    configId: undefined,
    activeModel: legacy ? { id: legacy.currentModelId } : undefined,
    models:
      legacy?.availableModels.map(({ modelId, name, description, _meta }) => ({
        id: modelId,
        name,
        ...(description != null && { description }),
        ...(_meta != null && { _meta })
      })) ?? []
  }
}

export function acpAuthMethods(response: InitializeResponse) {
  return (response.authMethods ?? []).flatMap((method) => {
    const rawType = 'type' in method ? (method.type as string | undefined) : undefined
    const terminal = rawType === 'terminal'
    const legacyTerminal = !terminal && !!method._meta?.['terminal-auth']
    if (!terminal && !legacyTerminal && rawType !== undefined && rawType !== 'agent') return []
    return [
      {
        id: method.id,
        name: method.name,
        type: terminal || legacyTerminal ? ('terminal' as const) : ('agent' as const),
        ...(legacyTerminal && { legacy: true as const }),
        ...(method.description != null && { description: method.description }),
        ...(terminal && 'args' in method && method.args !== undefined && { args: [...method.args] }),
        ...(terminal && 'env' in method && method.env !== undefined && { env: { ...method.env } })
      }
    ]
  })
}
