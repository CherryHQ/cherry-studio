import { type Logger } from '@libp2p/interface'
import { peerIdFromString } from '@libp2p/peer-id'
import { AbstractMessageStream } from '@libp2p/utils'

import { deviceIdentityId, readDeviceIdentity } from './identity'

export const p2pLabel = 'cherry-remote-v1'
export const p2pStun = 'stun:stun.cloudflare.com:3478'
export const p2pSignalTimeout = 15_000
export const p2pSignalBytes = 65_536
const frameBytes = 16_384
const streamBufferBytes = 4 * 1024 * 1024

export type P2pSignal = {
  kind: 'listen' | 'offer' | 'answer'
  desktop: string
  phone: string
  deviceId: string
  attempt: string
  at: number
  sdp: string
}

export type SignedP2pSignal = P2pSignal & { signature: string }

function signatureInput(value: P2pSignal): Uint8Array {
  const { kind, desktop, phone, deviceId, attempt, at, sdp } = value
  return new TextEncoder().encode(JSON.stringify([p2pLabel, kind, desktop, phone, deviceId, attempt, at, sdp]))
}

export async function signP2pSignal(identity: Uint8Array, value: P2pSignal): Promise<SignedP2pSignal> {
  const bytes = await readDeviceIdentity(identity).privateKey.sign(signatureInput(value))
  const signature = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return { ...value, signature }
}

export async function readP2pSignal(input: unknown): Promise<SignedP2pSignal | undefined> {
  try {
    if (typeof input !== 'string' || input.length > p2pSignalBytes) return
    const value: SignedP2pSignal = JSON.parse(input)
    const { kind, desktop, phone, deviceId, attempt, at, sdp, signature } = value
    if (kind !== 'listen' && kind !== 'offer' && kind !== 'answer') return
    if (typeof desktop !== 'string' || !desktop || desktop.length > 128) return
    if (typeof phone !== 'string' || phone.length > 128 || typeof deviceId !== 'string' || deviceId.length > 128) return
    if (typeof attempt !== 'string' || !/^[0-9a-f]{32}$/.test(attempt)) return
    if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > 30_000) return
    if (
      typeof sdp !== 'string' ||
      sdp.length > 32_768 ||
      (kind === 'listen' ? phone || deviceId || sdp : !phone || !deviceId || !sdp)
    )
      return
    if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) return
    const peer = peerIdFromString(kind === 'offer' ? phone : desktop)
    if (peer.type !== 'Ed25519') return
    const bytes = Uint8Array.from(signature.match(/../g)!, (part) => parseInt(part, 16))
    if (await peer.publicKey.verify(signatureInput(value), bytes))
      return { kind, desktop, phone, deviceId, attempt, at, sdp, signature }
  } catch {
    return
  }
}

export function p2pSignalUrl(input: string): string {
  const url = new URL(input)
  if (
    (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && url.hostname === '127.0.0.1')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('P2P signaling requires a WSS URL')
  return url.href
}

export function waitP2pMessage(socket: WebSocket, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const dispose = () => {
      socket.removeEventListener('message', message)
      socket.removeEventListener('close', failed)
      socket.removeEventListener('error', failed)
      signal.removeEventListener('abort', failed)
    }
    const message = (event: MessageEvent) => {
      dispose()
      resolve(event.data)
    }
    const failed = () => {
      dispose()
      reject(signal.reason ?? new Error('P2P signaling disconnected'))
    }
    socket.addEventListener('message', message)
    socket.addEventListener('close', failed)
    socket.addEventListener('error', failed)
    signal.addEventListener('abort', failed, { once: true })
  })
}

export async function p2pChallenge(socket: WebSocket, signal: AbortSignal): Promise<string> {
  const challenge = await waitP2pMessage(socket, signal)
  if (typeof challenge !== 'string' || !/^[0-9a-f]{32}$/.test(challenge)) throw new Error('Invalid P2P challenge')
  return challenge
}

type P2pDescription = { type: string; sdp?: string }

export interface P2pChannel {
  readonly label: string
  readonly ordered: boolean
  readonly readyState: string
  onmessage: ((event: { data: unknown }) => void) | null
  onopen: (() => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
  send(bytes: ArrayBuffer): void
  close(): void
}

export interface P2pPeer {
  readonly localDescription: P2pDescription | null
  readonly iceGatheringState: string
  onicegatheringstatechange: (() => void) | null
  ondatachannel: ((event: { channel: P2pChannel }) => void) | null
  createDataChannel(label: string, options: { ordered: boolean }): P2pChannel
  createOffer(): Promise<P2pDescription>
  createAnswer(): Promise<P2pDescription>
  setLocalDescription(description: P2pDescription): Promise<void>
  setRemoteDescription(description: P2pDescription): Promise<void>
  close(): void
}

export async function gatherP2pDescription(peer: P2pPeer, description: P2pDescription, signal: AbortSignal) {
  await peer.setLocalDescription(description)
  signal.throwIfAborted()
  if (peer.iceGatheringState !== 'complete') {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        peer.onicegatheringstatechange = null
        signal.removeEventListener('abort', abort)
      }
      const ready = () => {
        cleanup()
        resolve()
      }
      const abort = () => {
        cleanup()
        reject(signal.reason)
      }
      const timer = setTimeout(ready, 3500)
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === 'complete') ready()
      }
      signal.addEventListener('abort', abort, { once: true })
    })
  }
  const sdp = peer.localDescription?.sdp
  if (!sdp || !/(^|\n)a=candidate:/.test(sdp)) throw new Error('No P2P ICE candidates were gathered')
  return sdp
}

export function openP2pDataChannel(
  channel: P2pChannel,
  peer: P2pPeer,
  log: Logger,
  direction: 'inbound' | 'outbound',
  signal: AbortSignal
): Promise<P2pDataStream> {
  signal.throwIfAborted()
  if (channel.label !== p2pLabel || !channel.ordered) {
    channel.close()
    return Promise.reject(new Error('Unexpected P2P DataChannel'))
  }
  const stream = new P2pDataStream(
    {
      send(bytes) {
        channel.send(Uint8Array.from(bytes).buffer)
      },
      close() {
        channel.close()
        peer.close()
      },
      bind(receive, closed) {
        channel.onmessage = ({ data }) => {
          if (data instanceof ArrayBuffer) receive(new Uint8Array(data))
          else closed()
        }
        channel.onclose = channel.onerror = closed
      }
    },
    log,
    direction
  )
  return new Promise((resolve, reject) => {
    const abort = () => {
      channel.onopen = null
      stream.abort(new Error('P2P DataChannel cancelled'))
      reject(signal.reason)
    }
    const ready = () => {
      channel.onopen = null
      signal.removeEventListener('abort', abort)
      resolve(stream)
    }
    signal.addEventListener('abort', abort, { once: true })
    channel.onopen = ready
    if (channel.readyState === 'open') ready()
  })
}

export async function dialP2p(
  peer: P2pPeer,
  endpoint: string,
  desktop: string,
  deviceId: string,
  identity: Uint8Array,
  log: Logger,
  signal: AbortSignal
): Promise<P2pDataStream> {
  let socket: WebSocket | undefined
  let opened = false
  try {
    signal.throwIfAborted()
    socket = new WebSocket(p2pSignalUrl(endpoint))
    const challenge = p2pChallenge(socket, signal)
    void challenge.catch(() => {})
    const connecting = openP2pDataChannel(
      peer.createDataChannel(p2pLabel, { ordered: true }),
      peer,
      log,
      'outbound',
      signal
    )
    void connecting.catch(() => {})
    const sdp = await gatherP2pDescription(peer, await peer.createOffer(), signal)
    const offer = await signP2pSignal(identity, {
      kind: 'offer',
      desktop,
      deviceId,
      phone: deviceIdentityId(identity),
      attempt: await challenge,
      sdp,
      at: Date.now()
    })
    signal.throwIfAborted()
    const message = waitP2pMessage(socket, signal)
    void message.catch(() => {})
    socket.send(JSON.stringify(offer))
    const answer = await readP2pSignal(await message)
    if (
      answer?.kind !== 'answer' ||
      answer.desktop !== offer.desktop ||
      answer.phone !== offer.phone ||
      answer.deviceId !== offer.deviceId ||
      answer.attempt !== offer.attempt
    )
      throw new Error('Invalid P2P answer')
    socket.close()
    await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp })
    const stream = await connecting
    signal.throwIfAborted()
    opened = true
    return stream
  } finally {
    socket?.close()
    if (!opened) peer.close()
  }
}

export interface P2pDataPort {
  send(bytes: Uint8Array): void
  close(): void
  bind(receive: (bytes: Uint8Array) => void, closed: () => void): void
}

/** One outstanding frame bounds messages in the mobile native bridge as well as in SCTP. */
export class P2pDataStream extends AbstractMessageStream {
  private awaitingCredit = false
  private paused = false
  private creditOwed = false
  private ended = false

  constructor(
    private readonly port: P2pDataPort,
    log: Logger,
    direction: 'inbound' | 'outbound'
  ) {
    super({
      direction,
      log,
      maxMessageSize: frameBytes - 1,
      maxReadBufferLength: streamBufferBytes,
      maxWriteBufferLength: streamBufferBytes,
      inactivityTimeout: 60_000
    })
    port.bind(this.receiveFrame, this.finish)
  }

  private readonly receiveFrame = (bytes: Uint8Array) => {
    if (this.ended) return
    try {
      if (bytes.length === 1 && bytes[0] === 0 && this.awaitingCredit) {
        this.awaitingCredit = false
        this.onMuxerDrain()
      } else if (bytes.length >= 2 && bytes.length <= frameBytes && bytes[0] === 1 && !this.creditOwed) {
        this.creditOwed = true
        this.onData(bytes.subarray(1))
        this.sendCredit()
      } else {
        throw new Error('Invalid P2P frame')
      }
    } catch (error) {
      this.abort(error as Error)
    }
  }

  sendData(data: Parameters<AbstractMessageStream['sendData']>[0]) {
    if (this.awaitingCredit) return { sentBytes: 0, canSendMore: false }
    const sentBytes = Math.min(frameBytes - 1, data.byteLength)
    const frame = new Uint8Array(sentBytes + 1)
    frame[0] = 1
    frame.set(data.subarray(0, sentBytes), 1)
    this.awaitingCredit = true
    this.port.send(frame)
    return { sentBytes, canSendMore: false }
  }

  sendPause() {
    this.paused = true
  }

  sendResume() {
    this.paused = false
    this.sendCredit()
  }

  private sendCredit() {
    if (!this.ended && !this.paused && this.creditOwed) {
      this.creditOwed = false
      this.port.send(Uint8Array.of(0))
    }
  }

  private readonly finish = () => {
    if (this.ended) return
    this.ended = true
    this.onTransportClosed()
    this.port.close()
  }

  sendReset() {
    this.finish()
  }

  async close() {
    this.finish()
  }
}
