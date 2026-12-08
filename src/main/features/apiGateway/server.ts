import type { Server as HttpServer } from 'http'

import { application } from '@application'
import { loggerService } from '@logger'
import type { ApiGatewayRuntimeAddress } from '@shared/types/apiGateway'

import { buildApp } from './app'
import { McpSessionStore } from './McpSessionStore'
import type { GatewaySurface } from './middleware/auth'

const logger = loggerService.withContext('ApiGateway')

const GLOBAL_REQUEST_TIMEOUT_MS = 5 * 60_000
const GLOBAL_HEADERS_TIMEOUT_MS = GLOBAL_REQUEST_TIMEOUT_MS + 5_000
const GLOBAL_KEEPALIVE_TIMEOUT_MS = 60_000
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

export class ApiGateway {
  private readonly servers: NodeServerInfo[] = []
  private boundPort?: number
  private runtimeAddress: ApiGatewayRuntimeAddress | null = null
  private startPromise: Promise<ApiGatewayRuntimeAddress> | null = null
  private mcpSessions = new McpSessionStore()

  constructor(
    private readonly endpoint?: { host: string; port: number },
    private readonly surface: GatewaySurface = 'public'
  ) {}

  async start(): Promise<ApiGatewayRuntimeAddress> {
    if (this.startPromise) return this.startPromise
    if (this.isRunning()) {
      logger.warn('Server already running')
      const address = this.getRuntimeAddress()
      if (address) return address
      throw new Error('Unified Gateway runtime address is unavailable')
    }

    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async startInternal(overrideAddress?: { host: string; port: number }): Promise<ApiGatewayRuntimeAddress> {
    const preferences = application.get('PreferenceService')
    const configuredPort = preferences.get('feature.api_gateway.port')
    const configuredHost = preferences.get('feature.api_gateway.host')
    const host = overrideAddress?.host ?? this.endpoint?.host ?? configuredHost
    const port = overrideAddress?.port ?? this.endpoint?.port ?? configuredPort

    try {
      const boundPort = await this.bindDualStack(host, port)
      const retryAddress = await this.retryWithCurrentConfigIfChanged(
        { host: configuredHost, port: configuredPort },
        host,
        'startup'
      )
      if (retryAddress) return retryAddress
      const runtimeAddress = this.setRuntimeAddress(host, boundPort)
      logger.info('API server started', { hosts: this.getHosts(), port: boundPort })
      return runtimeAddress
    } catch (error) {
      if (this.surface !== 'public' || !this.isAddressInUseError(error) || port === 0) throw error

      logger.warn('Configured API gateway port is occupied; selecting an available port', { host, port })
      const fallbackPort = await this.bindDualStack(host, 0)
      const retryAddress = await this.retryWithCurrentConfigIfChanged(
        { host: configuredHost, port: configuredPort },
        host,
        'fallback'
      )
      if (retryAddress) return retryAddress

      try {
        await preferences.set('feature.api_gateway.port', fallbackPort)
      } catch (persistError) {
        await this.stop()
        throw persistError
      }
      logger.info('API gateway port updated after conflict', { host, previousPort: port, port: fallbackPort })
      return this.setRuntimeAddress(host, fallbackPort)
    }
  }

  private async bindDualStack(host: string, port: number): Promise<number> {
    try {
      await this.listen(host, port)
      const boundPort = this.getPort()
      this.boundPort = boundPort
      try {
        await this.listen(host === '0.0.0.0' ? '::' : '::1', boundPort)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL') throw error
        logger.info('IPv6 unavailable; listening on IPv4 only', { code })
      }
      return boundPort
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  private async retryWithCurrentConfigIfChanged(
    previousConfigured: { host: string; port: number },
    activeHost: string,
    phase: 'startup' | 'fallback'
  ): Promise<ApiGatewayRuntimeAddress | null> {
    if (this.surface !== 'public') return null
    const preferences = application.get('PreferenceService')
    const currentPort = preferences.get('feature.api_gateway.port')
    const currentHost = preferences.get('feature.api_gateway.host')
    const hostChanged = this.endpoint === undefined && currentHost !== previousConfigured.host
    const portChanged = currentPort !== previousConfigured.port
    if (!hostChanged && !portChanged) return null

    const nextHost = this.endpoint === undefined ? currentHost : activeHost
    const nextPort = currentPort
    logger.info(`API gateway config changed during ${phase}; retrying with the latest address`, {
      host: nextHost,
      port: nextPort
    })
    await this.stop()
    this.mcpSessions = new McpSessionStore()
    return this.startInternal({ host: nextHost, port: nextPort })
  }

  private setRuntimeAddress(host: string, port: number): ApiGatewayRuntimeAddress {
    this.runtimeAddress = { host, port }
    return { ...this.runtimeAddress }
  }

  private isAddressInUseError(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'EADDRINUSE'
  }

  private async listen(host: string, port: number): Promise<void> {
    const app = buildApp({ host, port, mcpSessions: this.mcpSessions, surface: this.surface })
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
      this.setRuntimeAddress(host, port)
    } catch (error) {
      releaseListeners()
      try {
        await bindListeners(previousHost)
      } catch (restoreError) {
        releaseListeners()
        logger.warn('Failed to restore API Gateway listeners', restoreError as Error)
        this.servers.length = 0
        this.boundPort = undefined
        this.runtimeAddress = null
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
    if (!this.servers.length) return
    try {
      // End MCP notification streams before waiting for their HTTP sockets to close.
      await this.mcpSessions.closeAll()
      await Promise.all(this.servers.map((server) => this.closeHttpServer(server)))
    } finally {
      this.servers.length = 0
      this.boundPort = undefined
      this.runtimeAddress = null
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

  getRuntimeAddress(): ApiGatewayRuntimeAddress | null {
    return this.runtimeAddress ? { ...this.runtimeAddress } : null
  }
}
