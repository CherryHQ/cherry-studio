import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

import { vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import * as relay from '@cherrystudio/relay-client'
import { defaultRelayLimits } from '@cherrystudio/relay-protocol'

import type { RemoteAccessService } from '../../remoteAccess/RemoteAccessService'

export async function loopback(host: RemoteAccessService) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No address')
  const url = 'ws://127.0.0.1:' + address.port
  const controller = new AbortController()
  const log = Object.assign(() => {}, { enabled: false, error() {}, trace() {}, newScope: () => log })
  const connect = relay.connectRelayStream
  const spy = vi
    .spyOn(relay, 'connectRelayStream')
    .mockImplementation((target, options) => connect(target, { ...options, createSocket: () => new WebSocket(url) }))
  const origin = 'https://relay.example.org'
  let directAvailable = true
  let pair: WebSocket[] = []
  let started = 0
  let session = randomUUID()
  server.on('connection', (ws, request) => {
    if (request.url === '/v1/remote/connect') {
      if (!directAvailable) return ws.terminate()
      host.accept(ws, '127.0.0.1')
      return
    }
    if (pair.length === 2) {
      pair = []
      started = 0
      session = randomUUID()
    }
    const sockets = pair
    sockets.push(ws)
    const ready = {
      v: 1 as const,
      type: 'ready' as const,
      sessionId: session,
      ownerEpoch: 'epoch',
      limits: defaultRelayLimits
    }
    ws.on('close', () => sockets.find((peer) => peer !== ws)?.close())
    ws.on('message', (data, binary) => {
      if (binary) {
        sockets.find((peer) => peer !== ws)?.send(data)
        return
      }
      const msg = JSON.parse(data.toString())
      if (msg.type === 'start') {
        if (++started === 2) for (const peer of sockets) peer.send(JSON.stringify(ready))
        return
      }
      const pending = { ...ready, type: 'pending', expiresInMs: 10000 }
      ws.send(JSON.stringify(pending))
      if (msg.type === 'connect') {
        void relay
          .attachRelayStream(
            { ...pending, type: 'offer', ticket: 'b'.repeat(64) },
            { origin, signal: controller.signal, log, createSocket: () => new WebSocket(url) }
          )
          .then((stream) => host['acceptStream'](stream, 'relay', origin))
      }
    })
  })
  return {
    port: address.port,
    relayDial: spy,
    closeDirect() {
      directAvailable = false
    },
    relay: { origin, targetId: 'a'.repeat(64) },
    drop() {
      for (const ws of server.clients) ws.terminate()
    },
    async close() {
      spy.mockRestore()
      controller.abort()
      for (const ws of server.clients) ws.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
