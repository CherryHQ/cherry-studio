import { randomUUID } from 'node:crypto'

import {
  fromJsonSchema,
  ProtocolError,
  ProtocolErrorCode,
  type ServerExtensionContext
} from '@modelcontextprotocol/server'
import {
  EventsExtension,
  EventsError,
  type EventHandle,
  type EventContext,
  type CheckContext
} from '@modelcontextprotocol/server/ext/events'

import {
  DEFAULT_EVENT_POLL_INTERVAL_MS,
  type EventDescriptor,
  type EventOccurrence,
  EVENT_LIST_CHANGED_NOTIFICATION_METHOD,
  EventsErrorCode,
  normalizeEventPollMs
} from './schemas'

interface BufferedOccurrence {
  seq: number
  event: EventOccurrence
}

type BusStreamListener = (entry: BufferedOccurrence) => void

export interface EmitEventOptions {
  eventId?: string
  timestamp?: string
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

  constructor(readonly maxBufferPerEvent = 200) {}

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
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new TypeError('MCP event data must be an object')
    const seq = this.nextSeq++
    return {
      seq,
      event: {
        eventId: opts?.eventId ?? randomUUID(),
        name: eventName,
        timestamp: opts?.timestamp ?? new Date().toISOString(),
        cursor: String(seq),
        data: data as Record<string, unknown>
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

  public poll(eventName: string, opts?: { cursor?: string | null; maxEvents?: number }) {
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

export class EventsServerExtension extends EventsExtension {
  private readonly registrations = new Map<string, { descriptor: EventDescriptor; handle: EventHandle }>()
  private unsubscribe?: () => void

  constructor(private readonly bus: InMemoryEventBus) {
    super({ checkIntervalMs: 250, defaultNextPollMs: 1_000 })
  }

  override setup(ctx: ServerExtensionContext) {
    super.setup(ctx)
    ctx.capability({ listChanged: true })
    this.syncCatalog()
    this.unsubscribe = this.bus.onListChanged(() => {
      this.syncCatalog()
      void ctx.mcp.server
        .notification({ method: EVENT_LIST_CHANGED_NOTIFICATION_METHOD, params: {} })
        .catch(() => undefined)
    })
  }

  private syncCatalog() {
    for (const [name, registration] of this.registrations) {
      if (this.bus.getDescriptor(name) === registration.descriptor) continue
      registration.handle.remove()
      this.registrations.delete(name)
    }
    for (const descriptor of this.bus.listEvents()) {
      const { name, delivery = ['push'] } = descriptor
      if (this.registrations.has(name) || !delivery.some((mode) => mode !== 'webhook')) continue
      const handle = this.registerEvent(name, {
        description: descriptor.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(descriptor.inputSchema ?? { type: 'object' }),
        payloadSchema: fromJsonSchema<Record<string, unknown>>(descriptor.payloadSchema ?? { type: 'object' }),
        _meta: descriptor._meta,
        delivery: {
          poll: delivery.includes('poll') ? undefined : false,
          push: delivery.includes('push') ? undefined : false
        },
        ...this.source(name)
      })
      this.registrations.set(name, { descriptor, handle })
    }
  }

  private source(name: string) {
    if (!this.bus.isDemandDriven(name)) {
      return {
        check: ({ maxEvents }: CheckContext, _args: unknown, cursor: string | null) =>
          this.bus.poll(name, { cursor, maxEvents })
      }
    }
    // Demand-driven providers (e.g. path watchers) must never share payloads between subscribers.
    const queues = new Map<string, { events: EventOccurrence[]; dispose: () => void; initial: boolean }>()
    return {
      onSubscribe: ({ subscriptionId }: EventContext, args: Record<string, unknown>) => {
        const events: EventOccurrence[] = []
        try {
          const dispose = this.bus.subscribe(
            name,
            ({ event }) => {
              if (events.length >= this.bus.maxBufferPerEvent) events.shift()
              events.push(event)
            },
            args
          )
          queues.set(subscriptionId, { events, dispose, initial: true })
        } catch (error) {
          throw new EventsError('invalidParams', error instanceof Error ? error.message : String(error))
        }
      },
      onUnsubscribe: ({ subscriptionId }: EventContext) => {
        queues.get(subscriptionId)?.dispose()
        queues.delete(subscriptionId)
      },
      check: ({ subscriptionId, maxEvents = 100 }: CheckContext) => {
        const queue = queues.get(subscriptionId)
        if (!queue) throw new EventsError('notFound', 'Event source closed')
        // The SDK discards the initial check. Keep synchronous emissions for the following page.
        const events = queue.initial ? [] : queue.events.splice(0, maxEvents)
        queue.initial = false
        return { events, cursor: null, hasMore: queue.events.length > 0 }
      }
    }
  }

  close() {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    for (const { handle } of this.registrations.values()) handle.remove()
    this.registrations.clear()
  }
}
