import { AsyncLocalStorage } from 'node:async_hooks'

import {
  type Client,
  type ClientExtension,
  type ClientExtensionContext,
  isJSONRPCRequest,
  ProtocolError,
  ProtocolErrorCode,
  type RequestOptions
} from '@modelcontextprotocol/client'

import {
  buildMcpParamHeadersForSchema,
  MCP_HEADER_MISMATCH_ERROR_CODE,
  scanXMcpHeaderDeclarations
} from '../mcpParamHeaders'
import {
  EVENT_ACTIVE_NOTIFICATION_METHOD,
  EVENT_ERROR_NOTIFICATION_METHOD,
  EVENT_HEARTBEAT_NOTIFICATION_METHOD,
  EVENT_OCCURRENCE_NOTIFICATION_METHOD,
  EVENT_TERMINATED_NOTIFICATION_METHOD,
  type EventDescriptor,
  EVENTS_EXTENSION_ID,
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  EventsErrorCode,
  EventStreamActiveParamsSchema,
  EventStreamErrorParamsSchema,
  EventStreamHeartbeatParamsSchema,
  EventStreamOccurrenceParamsSchema,
  EventStreamTerminatedParamsSchema,
  extractSubscriptionId,
  type ListEventsResult,
  ListEventsResultSchema,
  type McpEventStreamNotification,
  type OpenEventStreamHandle,
  type PollEventsParams,
  type PollEventsResult,
  PollEventsResultSchema,
  serverSupportsEvents,
  type StreamEventsParams,
  StreamEventsResultSchema,
  validateEventHeaders
} from './schemas'

const MAX_STREAM_REQUEST_TIMEOUT_MS = 2_147_483_647
const DEFAULT_STREAM_OPEN_TIMEOUT_MS = 15_000

interface TransportLike {
  send: (message: unknown, options?: unknown) => Promise<void>
}

const PERMANENT_EVENT_RPC_ERROR_CODES = new Set<number>([
  ProtocolErrorCode.MethodNotFound,
  ProtocolErrorCode.InvalidParams,
  EventsErrorCode.NotFound,
  EventsErrorCode.Forbidden,
  EventsErrorCode.Unsupported
])

/** Identify permanent JSON-RPC / SEP-3415 rejections that cannot succeed on blind retry. */
export function isPermanentEventRpcError(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && !seen.has(current) && seen.size < 16) {
    seen.add(current)
    const code = ProtocolError.isInstance(current) ? current.code : (current as { code?: unknown }).code
    if (typeof code === 'number' && PERMANENT_EVENT_RPC_ERROR_CODES.has(code)) {
      return true
    }
    current = 'cause' in current ? current.cause : undefined
  }
  return false
}

interface PendingStreamOpener {
  settle: (
    outcome:
      | { kind: 'active'; active: Extract<McpEventStreamNotification, { kind: 'active' }> }
      | { kind: 'error'; error: Error }
  ) => void
}

interface ActiveStreamRecord {
  close: () => void
}

export class EventsClientExtension implements ClientExtension {
  public readonly id = EVENTS_EXTENSION_ID
  private client: Client | undefined
  private readonly pendingOpeners = new Map<string, PendingStreamOpener>()
  private readonly activeStreams = new Map<string, ActiveStreamRecord>()
  private readonly descriptorsByName = new Map<string, EventDescriptor>()
  private readonly outboundStreamStorage = new AsyncLocalStorage<(requestId: string | number) => void>()
  private readonly hookedTransports = new WeakSet<TransportLike>()

  constructor(private readonly onNotification?: (notification: McpEventStreamNotification) => void) {}

  private ensureOutboundStreamHook(client: Client): void {
    const transport = client.transport as unknown as TransportLike | undefined
    if (!transport || this.hookedTransports.has(transport)) return
    this.hookedTransports.add(transport)
    const origSend = transport.send.bind(transport)
    transport.send = async (message, sendOptions) => {
      const registerOpener = this.outboundStreamStorage.getStore()
      if (registerOpener && isJSONRPCRequest(message)) {
        if (message.method === EVENTS_STREAM_METHOD) {
          registerOpener(message.id)
        }
      }
      return origSend(message, sendOptions)
    }
  }

  private buildRequestHeaders(
    eventName: string,
    args: Record<string, unknown> | undefined,
    extraHeaders?: Record<string, string>
  ): Record<string, string> | undefined {
    const descriptor = this.descriptorsByName.get(eventName)
    const paramHeaders = descriptor ? buildMcpParamHeadersForSchema(descriptor.inputSchema, args) : {}
    if (Object.keys(paramHeaders).length === 0) return extraHeaders
    return {
      ...paramHeaders,
      ...extraHeaders
    }
  }

  public setup(ctx: ClientExtensionContext): void {
    this.client = ctx.client
    ctx.capability({})

    ctx.client.setNotificationHandler(
      EVENT_ACTIVE_NOTIFICATION_METHOD,
      { params: EventStreamActiveParamsSchema },
      (p) => {
        const streamId = extractSubscriptionId(p._meta)
        if (!streamId) return
        const activeNotif: Extract<McpEventStreamNotification, { kind: 'active' }> = {
          kind: 'active',
          streamId,
          cursor: p.cursor ?? null,
          truncated: p.truncated,
          heartbeatMs: p.heartbeatMs
        }
        // Correlate activations strictly by their originating request ID (`subscriptionId`).
        const opener = this.pendingOpeners.get(streamId)
        if (opener) {
          this.pendingOpeners.delete(streamId)
          opener.settle({ kind: 'active', active: activeNotif })
        }
        this.onNotification?.(activeNotif)
      }
    )

    ctx.client.setNotificationHandler(
      EVENT_OCCURRENCE_NOTIFICATION_METHOD,
      { params: EventStreamOccurrenceParamsSchema },
      (p) => {
        const streamId = extractSubscriptionId(p._meta)
        if (!streamId) return
        const occurrence = { ...p }
        Reflect.deleteProperty(occurrence, '_meta')
        this.onNotification?.({
          kind: 'event',
          streamId,
          event: occurrence,
          ...(p.cursor !== undefined ? { cursor: p.cursor } : {})
        })
      }
    )

    ctx.client.setNotificationHandler(
      EVENT_HEARTBEAT_NOTIFICATION_METHOD,
      { params: EventStreamHeartbeatParamsSchema },
      (p) => {
        const streamId = extractSubscriptionId(p._meta)
        if (!streamId) return
        this.onNotification?.({
          kind: 'heartbeat',
          streamId,
          ...(p.cursor !== undefined ? { cursor: p.cursor } : {})
        })
      }
    )

    ctx.client.setNotificationHandler(
      EVENT_ERROR_NOTIFICATION_METHOD,
      { params: EventStreamErrorParamsSchema },
      (p) => {
        const streamId = extractSubscriptionId(p._meta)
        if (!streamId) return
        this.onNotification?.({
          kind: 'error',
          streamId,
          code: p.error.code,
          message: p.error.message,
          ...(p.error.data !== undefined ? { data: p.error.data } : {})
        })
      }
    )

    ctx.client.setNotificationHandler(
      EVENT_TERMINATED_NOTIFICATION_METHOD,
      { params: EventStreamTerminatedParamsSchema },
      (p) => {
        const streamId = extractSubscriptionId(p._meta)
        if (!streamId) return
        this.onNotification?.({
          kind: 'terminated',
          streamId,
          code: p.error.code,
          message: p.error.message,
          ...(p.error.data !== undefined ? { data: p.error.data } : {})
        })
      }
    )
  }

  public get supported(): boolean {
    return this.client?.getProtocolEra() === 'modern' && serverSupportsEvents(this.client.getServerCapabilities())
  }

  private requireSupportedClient(): Client {
    if (!this.client) throw new Error('Events client extension is not attached to a Client')
    if (!this.supported) throw new Error('Server does not advertise io.modelcontextprotocol/events on 2026-07-28')
    return this.client
  }

  public closeAll(): void {
    for (const opener of [...this.pendingOpeners.values()]) {
      opener.settle({ kind: 'error', error: new Error('MCP connection closed before event stream activated') })
    }
    this.pendingOpeners.clear()
    for (const stream of [...this.activeStreams.values()]) {
      stream.close()
    }
    this.activeStreams.clear()
  }

  public async listEvents(
    cursor?: string,
    paramsMeta?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<ListEventsResult> {
    const client = this.requireSupportedClient()
    const result = await client.request(
      {
        method: EVENTS_LIST_METHOD,
        params: {
          ...(cursor !== undefined ? { cursor } : {}),
          ...(paramsMeta ? { _meta: paramsMeta } : {})
        }
      },
      ListEventsResultSchema,
      options
    )
    if (cursor === undefined) {
      this.descriptorsByName.clear()
    }
    const validEvents = result.events.filter((desc) => scanXMcpHeaderDeclarations(desc.inputSchema).valid)
    for (const desc of validEvents) {
      this.descriptorsByName.set(desc.name, desc)
    }
    return {
      ...result,
      events: validEvents
    }
  }

  private async refreshAllDescriptors(paramsMeta?: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    let cursor: string | undefined
    const seen = new Set<string>()
    do {
      const page = await this.listEvents(cursor, paramsMeta, signal ? { signal } : undefined)
      cursor = page.nextCursor
      if (cursor !== undefined) {
        if (seen.has(cursor)) break
        seen.add(cursor)
      }
    } while (cursor !== undefined)
  }

  public async pollEvents(
    params: PollEventsParams,
    paramsMeta?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<PollEventsResult> {
    const client = this.requireSupportedClient()
    if (params.arguments && Object.keys(params.arguments).length > 0 && !this.descriptorsByName.has(params.name)) {
      await this.refreshAllDescriptors(paramsMeta, options?.signal).catch(() => undefined)
    }
    const headers = validateEventHeaders(params.headers)
    const requestPayload = {
      method: EVENTS_POLL_METHOD,
      params: {
        ...params,
        ...(headers ? { headers } : {}),
        ...(paramsMeta ? { _meta: paramsMeta } : {})
      }
    }
    const buildOptions = (): RequestOptions | undefined => {
      const mergedHeaders = this.buildRequestHeaders(params.name, params.arguments, options?.headers)
      return mergedHeaders ? { ...options, headers: mergedHeaders } : options
    }
    try {
      return await client.request(requestPayload, PollEventsResultSchema, buildOptions())
    } catch (error) {
      if (ProtocolError.isInstance(error) && error.code === MCP_HEADER_MISMATCH_ERROR_CODE) {
        await this.refreshAllDescriptors(paramsMeta, options?.signal).catch(() => undefined)
        return client.request(requestPayload, PollEventsResultSchema, buildOptions())
      }
      throw error
    }
  }

  public async openStream(
    params: StreamEventsParams,
    paramsMeta?: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeout?: number; headers?: Record<string, string> }
  ): Promise<OpenEventStreamHandle> {
    if (params.arguments && Object.keys(params.arguments).length > 0 && !this.descriptorsByName.has(params.name)) {
      await this.refreshAllDescriptors(paramsMeta, options?.signal).catch(() => undefined)
    }
    return this.openStreamWithRetry(params, paramsMeta, options, false)
  }

  private openStreamWithRetry(
    params: StreamEventsParams,
    paramsMeta: Record<string, unknown> | undefined,
    options: { signal?: AbortSignal; timeout?: number; headers?: Record<string, string> } | undefined,
    retriedHeaderMismatch: boolean
  ): Promise<OpenEventStreamHandle> {
    const client = this.requireSupportedClient()
    this.ensureOutboundStreamHook(client)
    const headers = validateEventHeaders(params.headers)
    const streamAbort = new AbortController()

    if (options?.signal?.aborted) {
      return Promise.reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new DOMException('Event stream aborted', 'AbortError')
      )
    }

    const onCallerAbort = () => {
      streamAbort.abort(options?.signal?.reason)
    }
    options?.signal?.addEventListener('abort', onCallerAbort, { once: true })

    let resolvedStreamId: string | undefined
    let closedLocally = false
    const close = () => {
      if (closedLocally) return
      closedLocally = true
      options?.signal?.removeEventListener('abort', onCallerAbort)
      if (resolvedStreamId) this.activeStreams.delete(resolvedStreamId)
      streamAbort.abort(new DOMException('Event stream closed', 'AbortError'))
    }

    const mergedHeaders = this.buildRequestHeaders(params.name, params.arguments, options?.headers)
    let resolvedRequestId: string | undefined
    const removeOpener = () => {
      if (resolvedRequestId !== undefined) {
        this.pendingOpeners.delete(resolvedRequestId)
      }
    }

    let opener!: PendingStreamOpener
    const startupTimeoutMs = options?.timeout ?? DEFAULT_STREAM_OPEN_TIMEOUT_MS
    let startupTimer: ReturnType<typeof setTimeout> | undefined
    const abortListener = () => {
      opener.settle({
        kind: 'error',
        error:
          options?.signal?.reason instanceof Error
            ? options.signal.reason
            : new DOMException('Event stream aborted', 'AbortError')
      })
    }

    const handlePromise = new Promise<OpenEventStreamHandle>((resolve, reject) => {
      let settled = false
      startupTimer = setTimeout(() => {
        opener.settle({
          kind: 'error',
          error: new Error(`Timed out waiting for notifications/events/active after ${startupTimeoutMs} ms`)
        })
      }, startupTimeoutMs)

      options?.signal?.addEventListener('abort', abortListener, { once: true })

      opener = {
        settle: (outcome) => {
          if (settled) return
          settled = true
          if (startupTimer) clearTimeout(startupTimer)
          options?.signal?.removeEventListener('abort', abortListener)
          removeOpener()
          if (outcome.kind === 'error') {
            close()
            reject(outcome.error)
            return
          }
          resolvedStreamId = outcome.active.streamId
          this.activeStreams.set(resolvedStreamId, { close })
          resolve({
            streamId: resolvedStreamId,
            cursor: outcome.active.cursor,
            truncated: outcome.active.truncated,
            heartbeatMs: outcome.active.heartbeatMs,
            close,
            done
          })
        }
      }
    })

    const requestPromise = this.outboundStreamStorage.run(
      (requestId) => {
        resolvedRequestId = String(requestId)
        this.pendingOpeners.set(resolvedRequestId, opener)
      },
      () =>
        client.request(
          {
            method: EVENTS_STREAM_METHOD,
            params: {
              ...params,
              ...(headers ? { headers } : {}),
              ...(paramsMeta ? { _meta: paramsMeta } : {})
            }
          },
          StreamEventsResultSchema,
          {
            signal: streamAbort.signal,
            timeout: MAX_STREAM_REQUEST_TIMEOUT_MS,
            ...(mergedHeaders ? { headers: mergedHeaders } : {})
          }
        )
    )

    const done = requestPromise
      .then(() => undefined)
      .catch((error: unknown) => {
        if (!closedLocally && !streamAbort.signal.aborted) {
          throw error
        }
      })
      .finally(() => {
        options?.signal?.removeEventListener('abort', onCallerAbort)
        if (resolvedStreamId) this.activeStreams.delete(resolvedStreamId)
      })
    // Prevent unhandled rejections if a stream closes before callers await `done`.
    void done.catch(() => undefined)

    requestPromise.then(
      () => {
        opener.settle({
          kind: 'error',
          error: new Error('events/stream finished before notifications/events/active was received')
        })
      },
      (error: unknown) => {
        opener.settle({
          kind: 'error',
          error: error instanceof Error ? error : new Error(String(error))
        })
      }
    )

    return handlePromise.catch(async (error) => {
      if (
        !retriedHeaderMismatch &&
        ProtocolError.isInstance(error) &&
        error.code === MCP_HEADER_MISMATCH_ERROR_CODE &&
        !options?.signal?.aborted
      ) {
        await this.refreshAllDescriptors(paramsMeta, options?.signal).catch(() => undefined)
        return this.openStreamWithRetry(params, paramsMeta, options, true)
      }
      throw error
    })
  }
}
