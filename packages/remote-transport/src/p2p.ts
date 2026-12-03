import type { Logger } from '@libp2p/interface'
import { AbstractMessageStream } from '@libp2p/utils'

import type { P2pIceCandidate } from '@cherrystudio/remote-protocol'

export const p2pLabel = 'cherry-remote-v1'
export const p2pStun = 'stun:stun.cloudflare.com:3478'
export const p2pBudgetMs = 3000
const frameBytes = 16_384
const iceBudgetBytes = 80 * 1024
const utf8 = new TextEncoder()
const streamBufferBytes = 4 * 1024 * 1024

type P2pDescription = { type: string; sdp?: string }

export class P2pSignalError extends Error {}

export interface P2pChannel {
  readonly label: string
  readonly ordered: boolean
  readonly protocol: string
  readonly maxRetransmits?: number | null
  readonly maxPacketLifeTime?: number | null
  binaryType: string
  readonly readyState: string
  onmessage: ((event: { data: unknown }) => void) | null
  onopen: (() => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
  send(bytes: ArrayBuffer): void
  close(): void
}

export interface P2pPeer {
  readonly iceGatheringState: string
  readonly localDescription: P2pDescription | null
  onicecandidate: ((event: { candidate: Partial<P2pIceCandidate> | null }) => void) | null
  addIceCandidate(candidate: P2pIceCandidate): Promise<void>
  ondatachannel: ((event: { channel: P2pChannel }) => void) | null
  createDataChannel(label: string, options: { ordered: boolean; protocol: string }): P2pChannel
  createOffer(): Promise<P2pDescription>
  createAnswer(): Promise<P2pDescription>
  setLocalDescription(description: P2pDescription): Promise<void>
  setRemoteDescription(description: P2pDescription): Promise<void>
  close(): void
}

export function openP2pDataChannel(
  channel: P2pChannel,
  peer: P2pPeer,
  log: Logger,
  direction: 'inbound' | 'outbound',
  signal: AbortSignal
): Promise<P2pDataStream> {
  signal.throwIfAborted()
  // The caller creates outbound channels with reliable options. Native bridges encode unset limits differently.
  const partiallyReliable =
    direction === 'inbound' && ((channel.maxRetransmits ?? -1) >= 0 || (channel.maxPacketLifeTime ?? -1) >= 0)
  if (channel.label !== p2pLabel || channel.protocol !== p2pLabel || !channel.ordered || partiallyReliable) {
    channel.close()
    return Promise.reject(new P2pSignalError('Unexpected P2P DataChannel'))
  }
  channel.binaryType = 'arraybuffer'
  return new Promise<P2pDataStream>((resolve, reject) => {
    const abort = () => {
      reject(signal.reason)
      stream.abort(new Error('P2P DataChannel cancelled'))
    }
    const clearOpening = () => {
      channel.onopen = null
      signal.removeEventListener('abort', abort)
    }
    const stream = new P2pDataStream(
      {
        send(bytes) {
          channel.send(Uint8Array.from(bytes).buffer)
        },
        close() {
          clearOpening()
          reject(new Error('P2P DataChannel closed before opening'))
          channel.onmessage = channel.onclose = channel.onerror = null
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
    const ready = () => {
      clearOpening()
      resolve(stream)
    }
    signal.addEventListener('abort', abort, { once: true })
    channel.onopen = ready
    if (channel.readyState === 'open') ready()
    else if (channel.readyState === 'closing' || channel.readyState === 'closed') void stream.close()
  })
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

/** One offer/answer and its bounded trickle queue. The caller owns signaling and the deadline. */
export class P2pNegotiation {
  private readonly local: (P2pIceCandidate | null)[] = []
  private readonly localCandidates = new Set<string>()
  private remoteCount = 0
  private localBytes = 0
  private remoteBytes = 0
  private localComplete = false
  private remoteComplete = false

  constructor(private readonly peer: P2pPeer) {
    peer.onicecandidate = ({ candidate }) => {
      if (candidate?.candidate) this.queueCandidate(candidate.candidate, candidate.sdpMid ?? '0')
      else this.completeLocal()
    }
  }

  private queueCandidate(input: string, sdpMid: string): void {
    const candidate = input.replace(/^a=/, '')
    if (
      this.localComplete ||
      this.localCandidates.size >= 64 ||
      candidate.length > 1800 ||
      !/ typ (?:host|srflx|prflx)(?: |$)/.test(candidate) ||
      this.localCandidates.has(candidate)
    )
      return
    const value = { candidate, sdpMid, sdpMLineIndex: 0 } as const
    const bytes = utf8.encode(JSON.stringify(value)).length
    if (this.localBytes + bytes > iceBudgetBytes) return
    this.localBytes += bytes
    this.localCandidates.add(candidate)
    this.local.push(value)
  }

  private completeLocal(): void {
    if (this.localComplete) return
    this.localComplete = true
    this.local.push(null)
  }

  async describe(description: P2pDescription): Promise<string> {
    await this.peer.setLocalDescription(description)
    if (!description.sdp) throw new Error('P2P session description unavailable')
    return description.sdp
      .split(/\r?\n/)
      .filter((line) => !/^a=(?:candidate:|end-of-candidates)/.test(line))
      .join('\r\n')
  }

  takeCandidates() {
    if (!this.localComplete && this.peer.iceGatheringState === 'complete') {
      const lines = this.peer.localDescription?.sdp?.split(/\r?\n/) ?? []
      const mid = lines.find((line) => line.startsWith('a=mid:'))?.slice(6)
      if (mid && lines.includes('a=end-of-candidates')) {
        // The desktop polyfill publishes the final snapshot before queued candidate callbacks run.
        for (const line of lines) if (line.startsWith('a=candidate:')) this.queueCandidate(line, mid)
        this.completeLocal()
      }
    }
    return this.local.splice(0, 8)
  }

  async addCandidates(candidates: (P2pIceCandidate | null)[]) {
    for (const candidate of candidates) {
      if (this.remoteComplete || (candidate && this.remoteCount >= 64))
        throw new P2pSignalError('Unexpected ICE candidate')
      if (!candidate) {
        this.remoteComplete = true
        continue
      }
      this.remoteCount++
      this.remoteBytes += utf8.encode(JSON.stringify(candidate)).length
      if (this.remoteBytes > iceBudgetBytes) throw new P2pSignalError('ICE candidate budget exceeded')
      try {
        await this.peer.addIceCandidate(candidate)
      } catch {
        throw new P2pSignalError('Invalid remote ICE candidate')
      }
    }
  }
}
