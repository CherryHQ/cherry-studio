import { setTimeout as delay } from 'node:timers/promises'

import { deviceIdentityId, type ChannelOptions } from '@cherrystudio/remote-transport'
import {
  gatherP2pDescription,
  openP2pDataChannel,
  type P2pDataStream,
  type P2pPeer,
  p2pChallenge,
  p2pSignalTimeout,
  p2pSignalUrl,
  p2pStun,
  readP2pSignal,
  type SignedP2pSignal,
  signP2pSignal
} from '@cherrystudio/remote-transport/p2p'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { loggerService } from '@logger'

const logger = loggerService.withContext('remoteP2p')

export async function listenForP2p(
  url: string,
  identity: Uint8Array,
  transportLogger: ChannelOptions['logger'],
  signal: AbortSignal,
  accept: (stream: P2pDataStream, phone: string, deviceId: string) => void
) {
  const { RTCPeerConnection } = await import('node-datachannel/polyfill')
  const desktop = deviceIdentityId(identity)
  const endpoint = p2pSignalUrl(url)
  const pending = new Set<string>()
  const seen = new Map<string, number>()

  async function answer(socket: WebSocket, offer: SignedP2pSignal) {
    const native = new RTCPeerConnection({ iceServers: [{ urls: p2pStun }] })
    const peer = native as unknown as P2pPeer
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(p2pSignalTimeout)])
    const channel = Promise.withResolvers<P2pDataStream>()
    const stop = () => channel.reject(deadline.reason)
    deadline.addEventListener('abort', stop, { once: true })
    void channel.promise.catch(() => {})
    let opened = false
    peer.ondatachannel = ({ channel: incoming }) => {
      peer.ondatachannel = ({ channel: extra }) => extra.close()
      openP2pDataChannel(incoming, peer, transportLogger.forComponent('remote-p2p'), 'inbound', deadline).then(
        channel.resolve,
        channel.reject
      )
    }
    try {
      await peer.setRemoteDescription({ type: 'offer', sdp: offer.sdp })
      const sdp = await gatherP2pDescription(peer, await peer.createAnswer(), deadline)
      const reply = await signP2pSignal(identity, { ...offer, kind: 'answer', at: Date.now(), sdp })
      deadline.throwIfAborted()
      socket.send(JSON.stringify(reply))
      const stream = await channel.promise
      deadline.throwIfAborted()
      const candidates = native.selectedCandidatePair()
      if (!candidates || candidates.local.type === 'relay' || candidates.remote.type === 'relay')
        throw new Error('P2P did not select a direct ICE pair')
      logger.info('Remote P2P ICE path selected', { local: candidates.local.type, remote: candidates.remote.type })
      accept(stream, offer.phone, offer.deviceId)
      opened = true
    } finally {
      deadline.removeEventListener('abort', stop)
      if (!opened) peer.close()
    }
  }

  while (!signal.aborted) {
    const socket = new WebSocket(endpoint)
    const closed = new Promise<void>((resolve) => {
      socket.addEventListener('close', () => resolve(), { once: true })
      socket.addEventListener('error', () => resolve(), { once: true })
    })
    const stop = () => socket.close()
    signal.addEventListener('abort', stop, { once: true })
    try {
      const attempt = await p2pChallenge(socket, AbortSignal.any([signal, AbortSignal.timeout(p2pSignalTimeout)]))
      socket.addEventListener('message', (event) => {
        void readP2pSignal(event.data)
          .then(async (offer) => {
            if (!offer || offer.kind !== 'offer' || offer.desktop !== desktop || signal.aborted) return
            for (const [id, until] of seen) if (Date.now() >= until) seen.delete(id)
            if (seen.size >= 128 || seen.has(offer.attempt) || pending.size >= 4 || pending.has(offer.deviceId)) return
            if (!apiGatewayPairedDeviceService.getRemoteAuthorization(offer.deviceId, offer.phone)) return
            seen.set(offer.attempt, offer.at + 30_000)
            pending.add(offer.deviceId)
            try {
              await answer(socket, offer)
            } finally {
              pending.delete(offer.deviceId)
            }
          })
          .catch(() => logger.debug('P2P attempt ended before acceptance'))
      })
      const registration = await signP2pSignal(identity, {
        kind: 'listen',
        desktop,
        attempt,
        phone: '',
        deviceId: '',
        sdp: '',
        at: Date.now()
      })
      signal.throwIfAborted()
      socket.send(JSON.stringify(registration))
      await closed
    } catch {
      if (!signal.aborted) logger.debug('P2P signaling registration failed')
    } finally {
      signal.removeEventListener('abort', stop)
      socket.close()
    }
    await delay(2000, undefined, { signal }).catch(() => {})
  }
}
