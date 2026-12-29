import type EventEmitter from 'events'
import http from 'http'
import { URL } from 'url'

import { UnauthorizedError } from '@modelcontextprotocol/client'

import { loggerService } from '@logger'
import { t } from '@main/i18n'

import type { OAuthCallbackServerOptions } from './types'

const logger = loggerService.withContext('Mcp:OAuthCallbackServer')

export class CallBackServer {
  private server: Promise<http.Server>
  private events: EventEmitter
  private authCallback?: URLSearchParams

  constructor(options: OAuthCallbackServerOptions) {
    const { port, path, events } = options
    this.events = events
    this.server = this.initialize(port, path)
  }

  initialize(port: number, path: string): Promise<http.Server> {
    const server = http.createServer((req, res) => {
      // Only handle requests to the callback path
      if (req.url?.startsWith(path)) {
        try {
          // Keep every callback parameter so the SDK can validate `iss` and
          // complete the authorization-server-bound exchange.
          const url = new URL(req.url, `http://127.0.0.1:${port}`)
          if (url.searchParams.has('code') || url.searchParams.has('error')) {
            this.authCallback = new URLSearchParams(url.searchParams)
            this.events.emit('auth-callback-received', this.authCallback)
            // Send success response to browser
            const title = t('settings.mcp.oauth.callback.title')
            const message = t('settings.mcp.oauth.callback.message')

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end(`
              <!DOCTYPE html>
              <html>
                <head>
                  <meta charset="utf-8">
                  <title>${title}</title>
                  <style>
                    body {
                      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                      display: flex;
                      justify-content: center;
                      align-items: center;
                      height: 100vh;
                      margin: 0;
                      background: #ffffff;
                    }
                    .container {
                      text-align: center;
                      padding: 2rem;
                    }
                    h1 {
                      color: #2d3748;
                      margin: 0 0 0.5rem 0;
                      font-size: 24px;
                      font-weight: 600;
                    }
                    p {
                      color: #718096;
                      margin: 0;
                      font-size: 14px;
                    }
                  </style>
                </head>
                <body>
                  <div class="container">
                    <h1>${title}</h1>
                    <p>${message}</p>
                  </div>
                </body>
              </html>
            `)
          } else {
            res.writeHead(400, { 'Content-Type': 'text/plain' })
            res.end('Missing OAuth callback parameters')
          }
        } catch (error) {
          logger.error('Error processing OAuth callback:', error as Error)
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('Internal Server Error')
        }
      } else {
        // Not a callback request
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not Found')
      }
    })

    // Handle server errors
    server.on('error', (error) => {
      logger.error('OAuth callback server error:', error)
    })

    return new Promise<http.Server>((resolve, reject) => {
      server.listen(port, '127.0.0.1', () => {
        logger.info(`OAuth callback server listening on 127.0.0.1:${port}`)
        resolve(server)
      })

      server.on('error', (error) => {
        reject(error)
      })
    })
  }

  get getServer(): Promise<http.Server> {
    return this.server
  }

  /** Accepts a pasted callback URL so authorization can finish when loopback redirect fails. */
  submitCallbackUrl(rawUrl: string): void {
    let parsed: URL
    try {
      parsed = new URL(rawUrl.trim())
    } catch {
      throw new Error(t('settings.mcp.oauth.callback.invalid_url'))
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(t('settings.mcp.oauth.callback.invalid_url'))
    }
    if (!parsed.searchParams.has('code') && !parsed.searchParams.has('error')) {
      throw new Error(t('settings.mcp.oauth.callback.missing_params'))
    }
    this.authCallback = new URLSearchParams(parsed.searchParams)
    this.events.emit('auth-callback-received', this.authCallback)
  }

  async close(): Promise<void> {
    const server = await this.server.catch(() => undefined)
    if (!server?.listening) return
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  /**
   * Resolve with the OAuth authorization code, or reject if none arrives within
   * `timeoutMs`. Without the reject path the caller's `await` hangs forever on a
   * cancelled / never-completed callback, leaking the connect attempt and its status.
   */
  async waitForAuthCallback(timeoutMs = 300_000, signal?: AbortSignal): Promise<URLSearchParams> {
    signal?.throwIfAborted()
    if (this.authCallback) return new URLSearchParams(this.authCallback)
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        this.events.off('auth-callback-received', onCallback)
        signal?.removeEventListener('abort', onAbort)
      }
      // Consent pages often close without redirecting on cancel, so an expired wait means abandoned.
      const notCompleted = () => new UnauthorizedError(t('settings.mcp.oauth.not_completed'))
      const onAbort = () => {
        cleanup()
        const reason = signal?.reason
        reject(reason instanceof DOMException && reason.name === 'TimeoutError' ? notCompleted() : reason)
      }
      const onCallback = (params: URLSearchParams) => {
        cleanup()
        resolve(params)
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(notCompleted())
      }, timeoutMs)
      this.events.once('auth-callback-received', onCallback)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}
