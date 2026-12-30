import type { McpEventDescriptor } from '@cherrystudio/protocol/domain/mcp'
import { type EmitEventOptions, InMemoryEventBus } from '@main/ai/mcp/extensions/events'
import type { Disposable } from '@main/core/lifecycle'

/**
 * Compile-time type catalog for internal SEP-3415 (`cherry-events`) payloads.
 *
 * Domain modules extend this interface via TypeScript declaration merging:
 *
 *   declare module '@main/ai/mcp/events/internalEventRegistry' {
 *     interface CherryInternalEventRegistry {
 *       'domain.something': { id: string }
 *     }
 *   }
 *
 * Path-alias note: the `declare module` path MUST match `@main/ai/mcp/events/internalEventRegistry`
 * so declaration merging binds across main-process modules.
 */
export interface CherryInternalEventRegistry {}

/** All internal event names declared in `CherryInternalEventRegistry`. */
export type CherryInternalEventName = keyof CherryInternalEventRegistry & string

/** Typed payload for a declared internal event name. */
export type CherryInternalEventPayloadOf<K extends CherryInternalEventName> = CherryInternalEventRegistry[K]

/** Typed publisher handle returned to a push-model internal event provider. */
export interface CherryInternalEventPublisher<TPayload> extends Disposable {
  emit(payload: TPayload, opts?: EmitEventOptions): void
}

/** Demand-driven internal event provider activated only while active subscribers exist. */
export interface CherryInternalEventSource<TPayload> {
  validateArguments?: (args: Record<string, unknown> | undefined) => void
  activate: (
    args: Record<string, unknown> | undefined,
    emit: (payload: TPayload, opts?: EmitEventOptions) => void
  ) => Disposable
}

/**
 * Inverted host registry allowing Cherry Studio subsystems and plugins to register
 * and withdraw their own SEP-3415 events and demand-driven event sources.
 */
export class InternalEventRegistry {
  public readonly bus: InMemoryEventBus

  constructor(maxBufferPerEvent = 500) {
    this.bus = new InMemoryEventBus(maxBufferPerEvent)
  }

  public registerEvent<K extends CherryInternalEventName>(
    descriptor: McpEventDescriptor & { name: K }
  ): CherryInternalEventPublisher<CherryInternalEventPayloadOf<K>> {
    this.bus.registerEvent(descriptor)
    let disposed = false
    return {
      emit: (payload, opts) => {
        if (disposed) return
        this.bus.emit(descriptor.name, payload, opts)
      },
      dispose: () => {
        if (disposed) return
        disposed = true
        this.bus.unregisterEvent(descriptor.name)
      }
    }
  }

  public registerEventSource<K extends CherryInternalEventName>(
    descriptor: McpEventDescriptor & { name: K },
    source: CherryInternalEventSource<CherryInternalEventPayloadOf<K>>
  ): Disposable {
    this.bus.registerSource(descriptor, {
      validateArguments: source.validateArguments,
      activate: (args, rawEmit) => source.activate(args, (payload, opts) => rawEmit(payload, opts))
    })
    let disposed = false
    return {
      dispose: () => {
        if (disposed) return
        disposed = true
        this.bus.unregisterEvent(descriptor.name)
      }
    }
  }

  public validateArguments(eventName: string, args: Record<string, unknown> | undefined): void {
    this.bus.validateArguments(eventName, args)
  }
}

/** Shared singleton registry backing the in-process `cherry-events` SEP-3415 bus. */
export const internalEventRegistry = new InternalEventRegistry()
