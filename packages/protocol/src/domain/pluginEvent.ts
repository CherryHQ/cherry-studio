/**
 * Canonical plugin domain event envelope metadata shared between Main IPC schemas
 * (`src/shared/ipc/schemas/plugin.ts`) and `@cherrystudio/plugin-sdk`.
 *
 * Zero-runtime single source of truth so wire metadata cannot drift across packages.
 */
export type PluginEventSource = 'mutation' | 'poll' | 'webhook' | 'manual'

export interface PluginEventMeta {
  readonly eventId?: string
  readonly occurredAt?: number
  readonly source?: PluginEventSource
  readonly version?: number
}
