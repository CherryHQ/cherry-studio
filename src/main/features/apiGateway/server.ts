import type { Server as HttpServer } from 'http'
import { createConnection } from 'node:net'

import { application } from '@application'
import { loggerService } from '@logger'
import type { InternalMcpGatewayRegistry } from '@main/ai/mcp/gateway/InternalMcpGatewayRegistry'

import { buildApp } from './app'
import { McpSessionStore } from './McpSessionStore'
import type { GatewaySurface } from './middleware/auth'

const logger = loggerService.withContext('ApiGateway')

const GLOBAL_REQUEST_TIMEOUT_MS = 5 * 60_000
const GLOBAL_HEADERS_TIMEOUT_MS = GLOBAL_REQUEST_TIMEOUT_MS + 5_000
const GLOBAL_KEEPALIVE_TIMEOUT_MS = 60_000
const PORT_PROBE_TIMEOUT_MS = 250
/** How long a still-running response may delay shutdown before its socket is destroyed. */
const SHUTDOWN_GRACE_MS = 3_000

// The Node adapter returns srvx internals, not the Bun server type exposed by Elysia.
type NodeServerInfo = {
  stop: () => Promise<unknown>
  raw: {
    node: { server: HttpServer }
    ready: () => Promise<unknown>
  }
}

/** Resolves `true` if `promise` settled within `ms`, `false` on timeout — the promise keeps running. */
function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
    void promise.then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

async function assertPortAvailable(port: number): Promise<void> {
  // A wildcard and a loopback listener can share a port on macOS.
  const occupied = await Promise.all(
    ['127.0.0.1', '::1'].map(
      (host) =>
        new Promise<string | undefined>((resolve) => {
          let socket
          try {
            socket = createConnection({ host, port })
          } catch {
            resolve(undefined)
            return
          }

          let finished = false
          const finish = (address?: string) => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            socket.destroy()
            resolve(address)
          }
          const timer = setTimeout(() => finish(), PORT_PROBE_TIMEOUT_MS)
          socket.once('connect', () => finish(host))
          socket.once('error', () => finish())
        })
    )
  )
  const address = occupied.find(Boolean)
  if (address) {
    throw Object.assign(new Error(`listen EADDRINUSE: address already in use ${address}:${port}`), {
      code: 'EADDRINUSE',
      syscall: 'listen',
      address,
      port
    })
  }
}

export class ApiGateway {
  private readonly servers: NodeServerInfo[] = []
  private boundPort?: number
  private readonly mcpSessions = new McpSessionStore()

  constructor(
    private readonly endpoint?: { host: string; port: number },
    private readonly surface: GatewaySurface = 'public',
    private readonly internalMcpGateway?: InternalMcpGatewayRegistry
  ) {}

  async start(): Promise<void> {
    if (this.isRunning()) return
    const preferences = application.get('PreferenceService')
    const port = this.endpoint?.port ?? preferences.get('feature.api_gateway.port')
    const host = this.endpoint?.host ?? preferences.get('feature.api_gateway.host')
    try {
      if (port > 0) await assertPortAvailable(port)
      await this.listen(host, port)
      this.boundPort = this.getPort()
      try {
        await this.listen(host === '0.0.0.0' ? '::' : '::1', this.boundPort)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL') throw error
        logger.info('IPv6 unavailable; listening on IPv4 only', { code })
      }
      logger.info('API server started', { hosts: this.getHosts(), port: this.boundPort })
    } catch (error) {
      // Rollback only releases this candidate's partial listeners; the shared internal MCP registry
      // belongs to ApiGatewayService and must stay open for bind retries and future sessions.
      await this.stopListeners({ closeInternalMcpGateway: false })
      throw error
    }
  }

  private async listen(host: string, port: number): Promise<void> {
    const app = buildApp({
      host,
      port,
      mcpSessions: this.mcpSessions,
      surface: this.surface,
      internalMcpGateway: this.surface === 'internal' ? this.internalMcpGateway : undefined
    })
    // Explicit IPv6-only sockets avoid platform-dependent dual-stack defaults.
    const options = { port, hostname: host, reusePort: false, gracefulShutdown: false, node: { ipv6Only: true } }
    let created: NodeServerInfo | undefined
    try {
      const server = await new Promise<NodeServerInfo>((resolve, reject) => {
        app.listen(options, (server: NodeServerInfo) => {
          created = server
          this.applyServerTimeouts(server.raw.node.server)
          void server.raw.ready().then(() => resolve(server), reject)
        })
      })
      this.servers.push(server)
    } catch (error) {
      if (created) await this.closeHttpServer(created)
      throw error
    }
  }

  getHosts(): string[] {
    return this.servers.flatMap((server) => {
      const address = server.raw.node.server.address()
      return address && typeof address !== 'string' ? [address.address] : []
    })
  }

  getHost(): string | undefined {
    return this.getHosts()[0]
  }

  async rebind(host: string): Promise<void> {
    const previousHost = this.getHost()
    if (previousHost === host) return
    const port = this.boundPort
    if (!previousHost || port === undefined) throw new Error('Unified Gateway has no TCP listener')

    const releaseListeners = () => {
      // Releasing listening handles does not terminate existing streams.
      for (const server of this.servers) {
        const http = server.raw.node.server
        if (http.listening) http.close()
      }
    }

    const bindListeners = async (nextHost: string) => {
      for (const [index, server] of this.servers.entries()) {
        const address = index === 0 ? nextHost : nextHost === '0.0.0.0' ? '::' : '::1'
        const http = server.raw.node.server
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => {
            http.off('listening', onListening)
            reject(error)
          }
          const onListening = () => {
            http.off('error', onError)
            resolve()
          }
          http.once('error', onError)
          http.once('listening', onListening)
          http.listen({ port, host: address, ipv6Only: true })
        })
      }
    }

    releaseListeners()
    try {
      await bindListeners(host)
    } catch (error) {
      releaseListeners()
      try {
        await bindListeners(previousHost)
      } catch (restoreError) {
        releaseListeners()
        logger.warn('Failed to restore API Gateway listeners', restoreError as Error)
        this.servers.length = 0
      }
      throw error
    }
  }

  private applyServerTimeouts(server: HttpServer): void {
    server.requestTimeout = GLOBAL_REQUEST_TIMEOUT_MS
    server.headersTimeout = Math.max(GLOBAL_HEADERS_TIMEOUT_MS, server.requestTimeout + 1_000)
    server.keepAliveTimeout = GLOBAL_KEEPALIVE_TIMEOUT_MS
    server.setTimeout(0)
  }

  async stop(): Promise<void> {
    await this.stopListeners({ closeInternalMcpGateway: true })
  }

  private async stopListeners(options: { readonly closeInternalMcpGateway: boolean }): Promise<void> {
    if (!this.servers.length) return
    try {
      // End MCP notification streams before waiting for their HTTP sockets to close.
      await Promise.all([
        this.mcpSessions.closeAll(),
        options.closeInternalMcpGateway ? this.internalMcpGateway?.closeAll() : undefined
      ])
      await Promise.all(this.servers.map((server) => this.closeHttpServer(server)))
    } finally {
      this.servers.length = 0
      this.boundPort = undefined
      logger.info('API server stopped')
    }
  }

  /**
   * Close the underlying Node http server, destroying leftover sockets once the grace period is up.
   *
   * `close()` releases the listening handle at once but only settles when the last connection ends.
   * A proxied SSE response is exactly such a connection and may never end on its own — the socket
   * timeout is disabled — so awaiting it alone leaves the user's off switch spinning forever.
   */
  private async closeHttpServer(server: NodeServerInfo): Promise<void> {
    const http = server.raw.node.server
    if (!http.listening) http.closeAllConnections?.()
    // `stop()` must never reject: `onDeactivate` rethrows, which would strand the service activated.
    const closed = Promise.resolve(server.stop()).catch((error: unknown) =>
      logger.warn('API server close failed', error as Error)
    )
    if (await settledWithin(closed, SHUTDOWN_GRACE_MS)) return

    logger.warn('API server still has open connections after the grace period; destroying them')
    http.closeAllConnections?.()
    // Stop waiting either way — the port is already released, whatever the remaining sockets do.
    await settledWithin(closed, SHUTDOWN_GRACE_MS)
  }

  isRunning(): boolean {
    return this.servers.length > 0 && this.servers.every((server) => server.raw.node.server.listening)
  }

  getPort(): number {
    const address = this.servers[0]?.raw.node.server.address()
    if (!address || typeof address === 'string') throw new Error('Unified Gateway is not listening on a TCP port')
    return address.port
  }
}
