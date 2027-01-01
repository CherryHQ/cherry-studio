import { randomUUID } from 'node:crypto'

import type { McpServerFactory } from '@modelcontextprotocol/server'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'

/** The component ID survives upgrades. An endpoint and its callers belong to just one activation. */
export class HostedMcpServer {
  readonly incarnation = randomUUID()
  readonly signal: AbortSignal
  private readonly revoked = new AbortController()
  private closing?: Promise<void>
  private id?: string
  private readonly mounts = new Map<string, { key: string; controller?: AbortController }>()

  constructor(
    readonly pluginId: string,
    private readonly factory: McpServerFactory,
    lifetime: AbortSignal,
    private readonly begin: () => () => void
  ) {
    this.signal = AbortSignal.any([lifetime, this.revoked.signal])
  }

  publish(id: string) {
    this.signal.throwIfAborted()
    this.id = id
    const agents = agentService.onAgentUpdated(({ agentId, agent }) => {
      if (!agent.mcps?.includes(id)) this.revoke(agentId)
    })
    const membership = agentService.onCatalogChanged(({ kind, agentIds }) => {
      if (kind === 'membership') for (const id of agentIds) this.revoke(id)
    })
    const servers = mcpServerService.onChanged(({ serverId, kind }) => {
      if (serverId !== id || kind === 'projected') return
      if (kind === 'deleted' || !mcpServerService.getById(id).isActive) {
        for (const agentId of this.mounts.keys()) this.revoke(agentId)
      }
    })
    this.signal.addEventListener(
      'abort',
      () => {
        agents.dispose()
        membership.dispose()
        servers.dispose()
        for (const agentId of this.mounts.keys()) this.revoke(agentId)
        mcpServerService.notifyAvailabilityChanged([id], 'projected')
        this.closing = application.get('McpRuntimeService').stopServer(id)
        // The activation owner awaits this promise and retries a failed close.
        void this.closing.catch(() => {})
      },
      { once: true }
    )
  }

  private revoke(agentId: string) {
    const mount = this.mounts.get(agentId)
    if (!mount?.controller) return
    this.mounts.set(agentId, { key: randomUUID() })
    mount.controller.abort()
  }

  mountKey(agentId: string) {
    return this.mounts.get(agentId)?.key ?? this.incarnation
  }

  /** A remove and re-add must not resurrect an old approval, even with the same Agent and server IDs. */
  mount(agentId: string) {
    this.signal.throwIfAborted()
    const key = this.mountKey(agentId)
    const controller = this.mounts.get(agentId)?.controller ?? new AbortController()
    this.mounts.set(agentId, { key, controller })
    return { key, signal: controller.signal }
  }

  owns(id: string) {
    return this.id === id && !this.signal.aborted
  }

  open(context: Parameters<McpServerFactory>[0]) {
    this.signal.throwIfAborted()
    if (!this.id) throw new Error('Unpublished MCP server')
    return this.factory(context)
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
