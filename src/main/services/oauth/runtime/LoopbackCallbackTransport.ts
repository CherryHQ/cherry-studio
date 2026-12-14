import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { loggerService } from '@logger'

import { OAuthServiceError } from '../errors'
import type { LoopbackCallbackConfig } from './types'

const logger = loggerService.withContext('LoopbackCallbackTransport')
const UNAVAILABLE_PORT_CODES = new Set(['EADDRINUSE', 'EACCES'])

export class LoopbackCallbackTransport {
  private activeServers: Server[] = []
  private busy = false
  /** Resolves with the redirect URI to authorize and exchange with once every host is listening. */
  ready: Promise<string>

  constructor(private readonly config: LoopbackCallbackConfig) {
    this.ready = Promise.resolve(config.redirectUri)
  }

  get isActive(): boolean {
    return this.busy
  }

  /**
   * Atomically reserve this transport for one sign-in. Returns `false` if a
   * flow is already in progress. Must be called *synchronously* before any
   * `await` in the caller — checking `isActive` and then awaiting `createClient`
   * leaves a window where a second sign-in slips through, binds the same port,
   * hits `EADDRINUSE`, and its error handler `close()`s the shared servers,
   * killing the first flow mid-callback.
   */
  tryAcquire(): boolean {
    if (this.busy) return false
    this.busy = true
    return true
  }

  close(): void {
    for (const server of this.activeServers) {
      server.close()
    }
    this.activeServers = []
    this.busy = false
  }

  waitForAuthorizationCode(expectedState: string, signal: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      // `AbortSignal.timeout` has no cancel: its internal timer fires ~10 min
      // later no matter what. Without this latch the stale abort would
      // `close()` the *shared* transport, tearing down a later sign-in's servers
      // mid-flight. Settle exactly once so a fired timer (or any late callback)
      // is a no-op.
      let settled = false
      const settleResolve = (code: string) => {
        if (settled) return
        settled = true
        resolve(code)
      }
      const settleReject = (error: unknown) => {
        if (settled) return
        settled = true
        this.close()
        reject(error)
      }

      const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? '', this.config.redirectUri)
        if (url.pathname !== this.config.path) {
          res.writeHead(404).end()
          return
        }

        const error = url.searchParams.get('error')
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')

        const respond = (message: string) => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(
            `<!doctype html><html><body style="font-family:system-ui;text-align:center;padding-top:64px">` +
              `<h2>${message}</h2><p>You can close this window and return to Cherry Studio.</p></body></html>`
          )
        }

        if (!state || state !== expectedState) {
          respond('Sign-in failed')
          return
        }
        if (error) {
          respond('Sign-in failed')
          settleReject(new OAuthServiceError(`OAuth provider returned error: ${error}`))
          return
        }
        if (!code) {
          respond('Sign-in failed')
          settleReject(new OAuthServiceError('No authorization code received'))
          return
        }

        respond('Signed in successfully')
        settleResolve(code)
      }

      let usedEphemeralPort = false
      /** Resolves with the bound port, or `port` when an absent `::1` is skipped. */
      const listen = (host: string, port: number, allowFallback: boolean) =>
        new Promise<number>((resolveListen, rejectListen) => {
          const server = createServer(handleRequest)
          this.activeServers.push(server)

          server.once('listening', () => {
            const address = server.address()
            resolveListen(address && typeof address === 'object' ? address.port : port)
          })
          // Closing during bind must also release callers waiting on `ready`.
          server.once('close', () => {
            rejectListen(new OAuthServiceError(`OAuth callback server on ${host} closed before it started listening`))
          })
          server.once('error', (err: NodeJS.ErrnoException) => {
            this.activeServers = this.activeServers.filter((activeServer) => activeServer !== server)
            if (host === '::1' && err.code === 'EADDRNOTAVAIL') {
              resolveListen(port)
              server.close()
              return
            }
            if (allowFallback && err.code && UNAVAILABLE_PORT_CODES.has(err.code)) {
              usedEphemeralPort = true
              logger.warn(`OAuth callback port ${host}:${port} is unavailable (${err.code}); using an ephemeral port`)
              resolveListen(listen(host, 0, false))
              server.close()
              return
            }
            rejectListen(
              new OAuthServiceError(`Failed to start OAuth callback server on ${host}:${port}: ${err.message}`, err)
            )
            server.close()
          })

          server.listen(port, host)
        })

      const [primaryHost, ...otherHosts] = this.config.hosts
      this.ready = listen(primaryHost, this.config.port, this.config.fallbackToEphemeralPort === true).then(
        async (port) => {
          await Promise.all(otherHosts.map((host) => listen(host, port, false)))
          if (!usedEphemeralPort) return this.config.redirectUri
          const redirectUri = new URL(this.config.redirectUri)
          redirectUri.port = String(port)
          return redirectUri.toString()
        }
      )
      void this.ready.catch(settleReject)

      const handleAbort = () => {
        settleReject(new OAuthServiceError('Sign-in timed out'))
      }
      if (signal.aborted) handleAbort()
      else signal.addEventListener('abort', handleAbort, { once: true })
    })
  }
}
