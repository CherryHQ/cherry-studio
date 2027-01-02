import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, STATUS_CODES } from 'node:http'
import type { AddressInfo } from 'node:net'

import { type WebSocket, WebSocketServer } from 'ws'

/** How the service turns a connection away before it exists. */
export interface HttpRefusal {
  readonly status: number
  readonly body?: object
}

/** A WebSocket service on this computer. What its connections say is up to the protocol. */
export class StandInServer<Connection, Refusal extends object> {
  readonly connections: Connection[] = []
  /** Turns away every connection while it is set. */
  refusal?: Refusal | HttpRefusal
  /** While true, a new connection does not learn that its settings were accepted. */
  hesitates = false
  private readonly http: Server = createServer()
  private readonly sockets = new WebSocketServer({ noServer: true, autoPong: false })

  constructor(
    connect: (socket: WebSocket, request: IncomingMessage, refusal?: Refusal, hesitates?: boolean) => Connection
  ) {
    this.http.on('upgrade', (request, socket, head) => {
      const { refusal } = this
      if (refusal && 'status' in refusal) {
        const body = JSON.stringify(refusal.body ?? {})
        socket.end(
          `HTTP/1.1 ${refusal.status} ${STATUS_CODES[refusal.status]}\r\n` +
            `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
        )
        return
      }
      this.sockets.handleUpgrade(request, socket, head, (client) => {
        this.connections.push(connect(client, request, refusal, this.hesitates))
      })
    })
  }

  async listen(): Promise<this> {
    this.http.listen(0, '127.0.0.1')
    await once(this.http, 'listening')
    return this
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.http.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    for (const client of this.sockets.clients) client.terminate()
    this.http.close()
    await once(this.http, 'close')
  }
}
