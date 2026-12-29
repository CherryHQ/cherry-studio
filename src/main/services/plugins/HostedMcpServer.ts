import { randomUUID } from 'node:crypto'

import { application } from '@application'
import type { PluginMcpServer } from '@cherrystudio/plugin-sdk/server'
import { mcpServerService } from '@data/services/McpServerService'

/** The component ID survives upgrades. An endpoint and its callers belong to just one activation. */
export class HostedMcpServer {
  readonly incarnation = randomUUID()
  readonly signal: AbortSignal
  private readonly revoked = new AbortController()
  private closing?: Promise<void>
  private id?: string

  constructor(
    readonly pluginId: string,
    private readonly factory: () => PluginMcpServer,
    lifetime: AbortSignal,
    private readonly begin: () => () => void
  ) {
    this.signal = AbortSignal.any([lifetime, this.revoked.signal])
  }

  publish(id: string) {
    this.signal.throwIfAborted()
    this.id = id
    this.signal.addEventListener(
      'abort',
      () => {
        mcpServerService.notifyAvailabilityChanged([id], 'projected')
        this.closing = application.get('McpRuntimeService').stopServer(id)
        // The activation owner awaits this promise and retries a failed close.
        void this.closing.catch(() => {})
      },
      { once: true }
    )
  }

  owns(id: string) {
    return this.id === id && !this.signal.aborted
  }

  open() {
    this.signal.throwIfAborted()
    if (!this.id) throw new Error('Unpublished MCP server')
    return this.factory()
  }

  async run<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const bound = AbortSignal.any([this.signal, signal])
    bound.throwIfAborted()
    const end = this.begin()
    try {
      const result = await operation(bound)
      bound.throwIfAborted()
      return result
    } finally {
      end()
    }
  }

  dispose() {
    this.revoked.abort()
  }

  async drain() {
    if (!this.id) return
    try {
      await (this.closing ?? application.get('McpRuntimeService').stopServer(this.id))
    } catch (error) {
      this.closing = undefined
      throw error
    }
  }
}
