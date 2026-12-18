import { randomUUID } from 'node:crypto'

import {
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
  type ServerExtension,
  type ServerExtensionContext
} from '@modelcontextprotocol/server'

import {
  classifyDesktopEventSupport,
  clientSupportsEvents,
  DEFAULT_EVENT_POLL_INTERVAL_MS,
  type EventDescriptor,
  type EventHeaderValue,
  type EventOccurrence,
  EVENT_ACTIVE_NOTIFICATION_METHOD,
  EVENT_HEARTBEAT_NOTIFICATION_METHOD,
  EVENT_LIST_CHANGED_NOTIFICATION_METHOD,
  EVENT_OCCURRENCE_NOTIFICATION_METHOD,
  EVENT_TERMINATED_NOTIFICATION_METHOD,
  EVENTS_EXTENSION_ID,
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  EventsErrorCode,
  ListEventsParamsSchema,
  normalizeEventPollMs,
  PollEventsParamsSchema,
  type PollEventsResult,
  SUBSCRIPTION_ID_META_KEY,
  StreamEventsParamsSchema,
  validateEventHeaders
} from './schemas'

interface BufferedOccurrence {
  seq: number
  event: EventOccurrence
}

type BusStreamListener = (entry: BufferedOccurrence) => void

export interface EmitEventOptions {
  eventId?: string
  timestamp?: string
  headers?: Record<string, EventHeaderValue>
}

export interface EventSourceHandle {
  dispose(): void
}

export interface EventSourceRegistration {
  validateArguments?: (args: Record<string, unknown> | undefined) => void
  activate: (
    args: Record<string, unknown> | undefined,
    emit: (data?: unknown, opts?: EmitEventOptions) => void
  ) => EventSourceHandle
}

export class InMemoryEventBus {
  private readonly descriptors = new Map<string, EventDescriptor>()
  private readonly buffers = new Map<string, BufferedOccurrence[]>()
  private readonly oldestSeq = new Map<string, number>()
  private readonly listeners = new Map<string, Set<BusStreamListener>>()
  private readonly sources = new Map<string, EventSourceRegistration>()
  private readonly activeSourceCleanups = new Map<string, Set<() => void>>()
  private readonly listChangedListeners = new Set<() => void>()
  private nextSeq = 1

  constructor(private readonly maxBufferPerEvent = 200) {}

  private disposeActiveSources(eventName: string): void {
    const cleanups = this.activeSourceCleanups.get(eventName)
    if (!cleanups) return
    for (const cleanup of [...cleanups]) cleanup()
    this.activeSourceCleanups.delete(eventName)
  }

  public registerEvent(descriptor: EventDescriptor): void {
    this.disposeActiveSources(descriptor.name)
    this.sources.delete(descriptor.name)
    this.descriptors.set(descriptor.name, descriptor)
    if (!this.buffers.has(descriptor.name)) {
      this.buffers.set(descriptor.name, [])
      this.oldestSeq.set(descriptor.name, 1)
    }
    this.fireListChanged()
  }

  public registerSource(descriptor: EventDescriptor, source: EventSourceRegistration): void {
    this.disposeActiveSources(descriptor.name)
    this.descriptors.set(descriptor.name, descriptor)
    this.sources.set(descriptor.name, source)
    if (!this.buffers.has(descriptor.name)) {
      this.buffers.set(descriptor.name, [])
      this.oldestSeq.set(descriptor.name, 1)
    }
    this.fireListChanged()
  }

  public isDemandDriven(eventName: string): boolean {
    return this.sources.has(eventName)
  }

  public validateArguments(eventName: string, args: Record<string, unknown> | undefined): void {
    this.sources.get(eventName)?.validateArguments?.(args)
  }

  public unregisterEvent(eventName: string): void {
    this.disposeActiveSources(eventName)
    this.sources.delete(eventName)
    if (!this.descriptors.delete(eventName)) return
    this.buffers.delete(eventName)
    this.oldestSeq.delete(eventName)
    this.listeners.delete(eventName)
    this.fireListChanged()
  }

  public onListChanged(listener: () => void): () => void {
    this.listChangedListeners.add(listener)
    return () => {
      this.listChangedListeners.delete(listener)
    }
  }

  private fireListChanged(): void {
    for (const listener of this.listChangedListeners) listener()
  }

  public listEvents(): EventDescriptor[] {
    return [...this.descriptors.values()]
  }

  public getDescriptor(eventName: string): EventDescriptor | undefined {
    return this.descriptors.get(eventName)
  }

  private createBufferedOccurrence(eventName: string, data?: unknown, opts?: EmitEventOptions): BufferedOccurrence {
    const headers = validateEventHeaders(opts?.headers)
    const seq = this.nextSeq++
    return {
      seq,
      event: {
        eventId: opts?.eventId ?? randomUUID(),
        name: eventName,
        timestamp: opts?.timestamp ?? new Date().toISOString(),
        cursor: String(seq),
        ...(data !== undefined ? { data } : {}),
        ...(headers ? { headers } : {})
      }
    }
  }

  public emit(eventName: string, data?: unknown, opts?: EmitEventOptions): EventOccurrence {
    if (!this.descriptors.has(eventName)) {
      throw new Error(`Unknown MCP event type: ${eventName}`)
    }
    const entry = this.createBufferedOccurrence(eventName, data, opts)

    const buf = this.buffers.get(eventName) ?? []
    buf.push(entry)
    while (buf.length > this.maxBufferPerEvent) {
      const evicted = buf.shift()
      if (evicted) this.oldestSeq.set(eventName, evicted.seq + 1)
    }
    this.buffers.set(eventName, buf)

    const subs = this.listeners.get(eventName)
    if (subs) {
      for (const listener of [...subs]) listener(entry)
    }
    return entry.event
  }

  public poll(eventName: string, opts?: { cursor?: string | null; maxEvents?: number }): PollEventsResult {
    const descriptor = this.descriptors.get(eventName)
    if (!descriptor) {
      throw new ProtocolError(EventsErrorCode.NotFound, `Unknown event type: ${eventName}`, { kind: 'event' })
    }

    const nextPollMs = normalizeEventPollMs(descriptor.defaultPollIntervalMs ?? DEFAULT_EVENT_POLL_INTERVAL_MS)
    if (opts?.cursor === undefined || opts.cursor === null) {
      const latestSeq =
        this.buffers.get(eventName)?.at(-1)?.seq ?? Math.max(0, (this.oldestSeq.get(eventName) ?? 1) - 1)
      return {
        events: [],
        cursor: String(latestSeq),
        truncated: false,
        hasMore: false,
        nextPollMs
      }
    }

    const buf = this.buffers.get(eventName) ?? []
    const oldestAvailable = this.oldestSeq.get(eventName) ?? 1
    let truncated = false

    const parsed = Number.parseInt(opts.cursor, 10)
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid event cursor: ${opts.cursor}`)
    }
    const afterSeq = parsed
    if (buf.length > 0 && afterSeq + 1 < oldestAvailable) {
      truncated = true
    }

    const limit = Math.max(1, Math.min(opts?.maxEvents ?? 50, 200))
    const matching = buf.filter((item) => item.seq > afterSeq)
    const slice = matching.slice(0, limit)
    const hasMore = matching.length > slice.length
    const cursor = slice.length > 0 ? String(slice[slice.length - 1].seq) : opts.cursor

    return {
      events: slice.map((item) => item.event),
      cursor,
      truncated,
      hasMore,
      nextPollMs
    }
  }

  public subscribe(eventName: string, listener: BusStreamListener, args?: Record<string, unknown>): () => void {
    const source = this.sources.get(eventName)
    if (source) {
      source.validateArguments?.(args)
      let disposed = false
      const emit = (data?: unknown, opts?: EmitEventOptions): void => {
        if (disposed) return
        listener(this.createBufferedOccurrence(eventName, data, opts))
      }
      const handle = source.activate(args, emit)
      let cleanups = this.activeSourceCleanups.get(eventName)
      if (!cleanups) {
        cleanups = new Set()
        this.activeSourceCleanups.set(eventName, cleanups)
      }
      const cleanup = () => {
        if (disposed) return
        disposed = true
        cleanups.delete(cleanup)
        if (cleanups.size === 0) this.activeSourceCleanups.delete(eventName)
        handle.dispose()
      }
      cleanups.add(cleanup)
      return cleanup
    }

    let subs = this.listeners.get(eventName)
    if (!subs) {
      subs = new Set()
      this.listeners.set(eventName, subs)
    }
    subs.add(listener)
    return () => {
      subs?.delete(listener)
      if (subs?.size === 0) this.listeners.delete(eventName)
    }
  }
}

interface ActiveServerStream {
  server: McpServer
  close: (error?: { code: number; message: string }) => void
}

export class EventsServerExtension implements ServerExtension {
  public readonly id = EVENTS_EXTENSION_ID
  private readonly servers = new Set<McpServer>()
  private readonly activeStreams = new Set<ActiveServerStream>()
  private unsubscribeListChanged?: () => void

  constructor(public readonly bus: InMemoryEventBus = new InMemoryEventBus()) {}

  private assertClientSupportsEvents(ctx: ServerContext): void {
    const clientCapabilities = ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined
    if (!clientSupportsEvents(clientCapabilities)) {
      throw new ProtocolError(
        ProtocolErrorCode.MissingRequiredClientCapability,
        `Client did not declare ${EVENTS_EXTENSION_ID}`
      )
    }
  }

  public setup(ctx: ServerExtensionContext): void {
    const mcpServer = ctx.mcp
    this.servers.add(mcpServer)
    const prevOnClose = mcpServer.server.onclose
    mcpServer.server.onclose = () => {
      this.servers.delete(mcpServer)
      for (const stream of [...this.activeStreams]) {
        if (stream.server === mcpServer) {
          stream.close({ code: EventsErrorCode.NotFound, message: 'Server closed' })
        }
      }
      prevOnClose?.()
    }
    if (!this.unsubscribeListChanged) {
      this.unsubscribeListChanged = this.bus.onListChanged(() => {
        for (const attached of this.servers) {
          void attached.server
            .notification({ method: EVENT_LIST_CHANGED_NOTIFICATION_METHOD, params: {} })
            .catch(() => undefined)
        }
      })
    }

    ctx.capability({ listChanged: true })

    ctx.setRequestHandler(EVENTS_LIST_METHOD, { params: ListEventsParamsSchema }, (_params, serverCtx) => {
      this.assertClientSupportsEvents(serverCtx)
      return { events: this.bus.listEvents() }
    })

    ctx.setRequestHandler(EVENTS_POLL_METHOD, { params: PollEventsParamsSchema }, (params, serverCtx) => {
      this.assertClientSupportsEvents(serverCtx)
      try {
        validateEventHeaders(params.headers)
      } catch (error) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error instanceof Error ? error.message : String(error))
      }
      const descriptor = this.bus.getDescriptor(params.name)
      if (!descriptor) {
        throw new ProtocolError(EventsErrorCode.NotFound, `Unknown event type: ${params.name}`, { kind: 'event' })
      }
      if (descriptor.delivery && !descriptor.delivery.includes('poll')) {
        throw new ProtocolError(EventsErrorCode.Unsupported, `Event "${params.name}" does not support poll delivery`, {
          feature: 'deliveryMode',
          value: 'poll'
        })
      }
      return this.bus.poll(params.name, { cursor: params.cursor, maxEvents: params.maxEvents })
    })

    ctx.setRequestHandler(EVENTS_STREAM_METHOD, { params: StreamEventsParamsSchema }, async (params, serverCtx) => {
      this.assertClientSupportsEvents(serverCtx)
      try {
        validateEventHeaders(params.headers)
      } catch (error) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error instanceof Error ? error.message : String(error))
      }

      const descriptor = this.bus.getDescriptor(params.name)
      if (!descriptor) {
        throw new ProtocolError(EventsErrorCode.NotFound, `Unknown event type: ${params.name}`, { kind: 'event' })
      }
      const support = classifyDesktopEventSupport(descriptor)
      if (!support.supported || (descriptor.delivery && !descriptor.delivery.includes('push'))) {
        throw new ProtocolError(EventsErrorCode.Unsupported, `Event "${params.name}" does not support push delivery`, {
          feature: 'deliveryMode',
          value: 'push'
        })
      }

      try {
        this.bus.validateArguments(params.name, params.arguments)
      } catch (error) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error instanceof Error ? error.message : String(error))
      }

      const meta = { [SUBSCRIPTION_ID_META_KEY]: serverCtx.mcpReq.id }
      const signal = serverCtx.mcpReq.signal
      const heartbeatMs = params.heartbeatMs ?? descriptor.heartbeatMs ?? 30_000
      const replay: PollEventsResult = this.bus.isDemandDriven(params.name)
        ? {
            events: [],
            cursor: params.cursor ?? null,
            truncated: false,
            hasMore: false,
            nextPollMs: 1_000
          }
        : this.bus.poll(params.name, { cursor: params.cursor, maxEvents: 200 })

      if (signal.aborted) {
        return { _meta: meta }
      }

      let currentCursor: string | null = replay.cursor
      let closed = false
      let discarding = false
      let activated = false
      let chain: Promise<void> = Promise.resolve()
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined
      let unsubscribe = () => {}
      const pendingEntries: BufferedOccurrence[] = []
      let finish!: () => void
      const done = new Promise<void>((resolve) => {
        finish = resolve
      })

      const enqueueNotification = (method: string, notifParams: Record<string, unknown>) => {
        if (discarding) return
        chain = chain
          .then(() =>
            discarding ? undefined : serverCtx.mcpReq.notify({ method, params: { ...notifParams, _meta: meta } })
          )
          .catch(() => abortStream())
      }

      const enqueueLiveEntry = (entry: BufferedOccurrence) => {
        currentCursor = String(entry.seq)
        enqueueNotification(EVENT_OCCURRENCE_NOTIFICATION_METHOD, {
          ...entry.event,
          cursor: currentCursor
        })
      }

      const closeStream = (terminationError?: { code: number; message: string }) => {
        if (closed) return
        closed = true
        pendingEntries.length = 0
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer)
          heartbeatTimer = undefined
        }
        unsubscribe()
        this.activeStreams.delete(streamRecord)
        if (terminationError && !discarding) {
          enqueueNotification(EVENT_TERMINATED_NOTIFICATION_METHOD, { error: terminationError })
        }
        finish()
      }

      const abortStream = () => {
        discarding = true
        closeStream()
      }

      const streamRecord: ActiveServerStream = { server: mcpServer, close: closeStream }
      this.activeStreams.add(streamRecord)

      const resetHeartbeat = () => {
        if (heartbeatTimer) clearInterval(heartbeatTimer)
        heartbeatTimer = setInterval(() => {
          if (!closed) {
            enqueueNotification(EVENT_HEARTBEAT_NOTIFICATION_METHOD, { cursor: currentCursor })
          }
        }, heartbeatMs)
      }

      try {
        // Buffer synchronous activate() emissions so notifications/events/active is always first.
        const subCleanup = this.bus.subscribe(
          params.name,
          (entry) => {
            if (closed) return
            if (!activated) {
              pendingEntries.push(entry)
              return
            }
            enqueueLiveEntry(entry)
            resetHeartbeat()
          },
          params.arguments
        )
        if (closed) subCleanup()
        else unsubscribe = subCleanup
      } catch (error) {
        discarding = true
        closed = true
        pendingEntries.length = 0
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer)
          heartbeatTimer = undefined
        }
        this.activeStreams.delete(streamRecord)
        finish()
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error instanceof Error ? error.message : String(error))
      }

      const onSignalAbort = () => abortStream()
      signal.addEventListener('abort', onSignalAbort, { once: true })

      if (signal.aborted) {
        abortStream()
      } else if (!closed) {
        enqueueNotification(EVENT_ACTIVE_NOTIFICATION_METHOD, {
          cursor: currentCursor,
          truncated: replay.truncated,
          heartbeatMs
        })
        for (const evt of replay.events) {
          enqueueNotification(EVENT_OCCURRENCE_NOTIFICATION_METHOD, evt)
        }
        activated = true
        for (const entry of pendingEntries) {
          if (closed) break
          enqueueLiveEntry(entry)
        }
        pendingEntries.length = 0
        if (!closed) {
          resetHeartbeat()
        }
      }

      await done
      signal.removeEventListener('abort', onSignalAbort)
      await chain
      return { _meta: meta }
    })
  }

  public close(): void {
    this.unsubscribeListChanged?.()
    this.unsubscribeListChanged = undefined
    for (const stream of [...this.activeStreams]) {
      stream.close({ code: EventsErrorCode.NotFound, message: 'Server closed' })
    }
    this.activeStreams.clear()
    this.servers.clear()
  }
}
