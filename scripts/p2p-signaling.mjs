import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

import { WebSocketServer, WebSocket } from 'ws'

import { p2pSignalBytes, p2pSignalTimeout, readP2pSignal } from '@cherrystudio/remote-transport/p2p'

export function createP2pSignaling() {
  const listeners = new Map()
  const attempts = new Map()
  const server = createServer((_, response) => response.writeHead(404).end())
  const sockets = new WebSocketServer({ server, path: '/p2p', maxPayload: p2pSignalBytes, perMessageDeflate: false })
  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (socket.alive === false) socket.terminate()
      else {
        socket.alive = false
        socket.ping()
      }
    }
  }, 15_000).unref()
  sockets.once('close', () => clearInterval(heartbeat))

  sockets.on('connection', (socket) => {
    if (sockets.clients.size > 128) return socket.close(1013)
    const challenge = randomBytes(16).toString('hex')
    let desktop
    let working = 0
    let offered = false
    const expires = setTimeout(() => socket.close(1008), p2pSignalTimeout).unref()
    socket.on('pong', () => {
      socket.alive = true
    })
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearTimeout(expires)
      if (listeners.get(desktop) === socket) listeners.delete(desktop)
      attempts.delete(challenge)
    })
    socket.send(challenge)
    socket.on('message', async (bytes, binary) => {
      if (binary || working >= (desktop ? 4 : 1)) return socket.close(1008)
      working++
      try {
        const signal = await readP2pSignal(bytes.toString())
        if (socket.readyState !== WebSocket.OPEN) return
        if (!signal) return socket.close(1008)
        if (desktop) {
          const pending = attempts.get(signal.attempt)
          if (
            signal.kind !== 'answer' ||
            signal.desktop !== desktop ||
            pending?.listener !== socket ||
            pending.phone !== signal.phone ||
            pending.deviceId !== signal.deviceId
          )
            return
          attempts.delete(signal.attempt)
          pending.socket.send(JSON.stringify(signal))
        } else if (signal.attempt !== challenge || offered) {
          socket.close(1008)
        } else if (signal.kind === 'listen') {
          desktop = signal.desktop
          clearTimeout(expires)
          listeners.get(desktop)?.close(1000)
          listeners.set(desktop, socket)
        } else if (signal.kind === 'offer') {
          offered = true
          const listener = listeners.get(signal.desktop)
          if (listener?.readyState !== WebSocket.OPEN || listener.bufferedAmount > 2 * p2pSignalBytes)
            return socket.close(1013)
          attempts.set(challenge, { listener, phone: signal.phone, deviceId: signal.deviceId, socket })
          listener.send(JSON.stringify(signal))
        } else {
          socket.close(1008)
        }
      } catch {
        socket.close(1011)
      } finally {
        working--
      }
    })
  })

  return {
    server,
    hasListener: (desktop) => listeners.has(desktop),
    close: () => {
      for (const socket of sockets.clients) socket.terminate()
      sockets.close()
      server.close()
    }
  }
}

if (import.meta.main) {
  const port = Number(process.env.CHERRY_P2P_SIGNAL_PORT ?? 8789)
  const { server } = createP2pSignaling()
  server.listen(port, '127.0.0.1', () => process.stdout.write(`P2P signaling listening on 127.0.0.1:${port}\n`))
}
