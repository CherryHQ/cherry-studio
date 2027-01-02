import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import v8 from 'node:v8'
import vm from 'node:vm'

import { afterEach, describe, expect, it } from 'vitest'

import { p2pMethods } from '@cherrystudio/remote-protocol'
import {
  openP2pDataChannel,
  p2pLabel,
  P2pNegotiation,
  P2pSignalError,
  type P2pDataStream,
  type P2pPeer
} from '@cherrystudio/remote-transport/p2p'

import { answerP2p } from '../p2pConnection'

// Loopback host candidates complete without external network access.
const localStun = 'stun:127.0.0.1:3478'

type TestComponentLogger = Parameters<typeof answerP2p>[2]
type TestLogger = ReturnType<TestComponentLogger['forComponent']>

const makeLogger = (): TestComponentLogger => {
  const base: TestLogger = Object.assign(() => {}, { trace() {}, error() {}, enabled: false, newScope: () => base })
  return { forComponent: () => base }
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function getGc(): () => void {
  if (typeof globalThis.gc === 'function') return globalThis.gc
  v8.setFlagsFromString('--expose_gc')
  return vm.runInNewContext('gc') as () => void
}

async function collectRefs(...refs: WeakRef<object>[]): Promise<void> {
  const gc = getGc()
  for (let i = 0; i < 20; i++) {
    await delay(10)
    gc()
    await delay(0)
    gc()
    if (refs.every((ref) => ref.deref() === undefined)) return
  }
}

async function sendAll(stream: P2pDataStream, payload: Uint8Array): Promise<void> {
  const chunkSize = 15_000
  for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
    const chunk = payload.subarray(offset, offset + chunkSize)
    if (!stream.send(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          stream.removeEventListener('close', onClose)
          resolve()
        }
        const onClose = () => {
          stream.removeEventListener('drain', onDrain)
          reject(new Error('Stream closed while waiting for drain'))
        }
        stream.addEventListener('drain', onDrain, { once: true })
        stream.addEventListener('close', onClose, { once: true })
      })
    }
  }
}

function createCollector(stream: P2pDataStream) {
  const chunks: Uint8Array[] = []
  let received = 0
  let waiter: { target: number; resolve: (data: Uint8Array) => void; reject: (err: Error) => void } | undefined

  const resolveIfReady = () => {
    if (!waiter || received < waiter.target) return
    const { target, resolve } = waiter
    waiter = undefined
    const out = new Uint8Array(target)
    let cursor = 0
    while (cursor < target) {
      const head = chunks[0]
      const take = Math.min(head.byteLength, target - cursor)
      out.set(head.subarray(0, take), cursor)
      cursor += take
      if (take === head.byteLength) chunks.shift()
      else chunks[0] = head.subarray(take)
    }
    received -= target
    resolve(out)
  }

  stream.addEventListener('message', (event) => {
    const bytes = event.data.subarray()
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    chunks.push(copy)
    received += copy.byteLength
    resolveIfReady()
  })

  stream.addEventListener('close', () => {
    if (waiter) {
      const { reject } = waiter
      waiter = undefined
      reject(new Error('Stream closed before receiving expected bytes'))
    }
  })

  return {
    readExact(target: number): Promise<Uint8Array> {
      return new Promise((resolve, reject) => {
        waiter = { target, resolve, reject }
        resolveIfReady()
      })
    }
  }
}

async function pumpCandidates(
  callerNeg: P2pNegotiation,
  answererNeg: P2pNegotiation,
  signal: AbortSignal
): Promise<void> {
  let callerDone = false
  let answererDone = false
  const association = '00000000-0000-4000-8000-000000000001'
  while (!signal.aborted && !(callerDone && answererDone)) {
    const fromCaller = callerNeg.takeCandidates()
    const fromAnswerer = answererNeg.takeCandidates()
    if (fromCaller.length > 0) {
      const params = p2pMethods['p2p.exchange'].params.parse({ association, candidates: fromCaller })
      if (signal.aborted) break
      try {
        await answererNeg.addCandidates(params.candidates)
      } catch (error) {
        if (signal.aborted) break
        throw error
      }
      if (fromCaller.includes(null)) callerDone = true
    }
    if (fromAnswerer.length > 0) {
      const result = p2pMethods['p2p.exchange'].result.parse({ candidates: fromAnswerer })
      if (signal.aborted) break
      try {
        await callerNeg.addCandidates(result.candidates)
      } catch (error) {
        if (signal.aborted) break
        throw error
      }
      if (fromAnswerer.includes(null)) answererDone = true
    }
    if (!signal.aborted && !(callerDone && answererDone) && fromCaller.length === 0 && fromAnswerer.length === 0) {
      await delay(15, undefined, { signal }).catch(() => {})
    }
  }
}

async function establishPair(signal: AbortSignal) {
  const { RTCPeerConnection } = await import('@webrtc-node/webrtc')
  const callerNative = new RTCPeerConnection({ iceServers: [{ urls: localStun }] })
  const callerPeer = callerNative as unknown as P2pPeer
  const callerNeg = new P2pNegotiation(callerPeer)
  const callerChannel = callerNative.createDataChannel(p2pLabel, { ordered: true, protocol: p2pLabel })
  const callerStreamPromise = openP2pDataChannel(
    callerChannel as unknown as Parameters<typeof openP2pDataChannel>[0],
    callerPeer,
    makeLogger().forComponent('remote-p2p'),
    'outbound',
    signal
  )

  const offerSdp = await callerNeg.describe(await callerPeer.createOffer())
  const offerParams = p2pMethods['p2p.offer'].params.parse({ sdp: offerSdp })

  let resolveAnswererStream!: (stream: P2pDataStream) => void
  let rejectAnswererStream!: (error: unknown) => void
  const answererStreamPromise = new Promise<P2pDataStream>((resolve, reject) => {
    resolveAnswererStream = resolve
    rejectAnswererStream = reject
  })

  const { answer, negotiation: answererNeg } = await answerP2p(
    offerParams.sdp,
    localStun,
    makeLogger(),
    signal,
    resolveAnswererStream,
    rejectAnswererStream
  )

  const offerResult = p2pMethods['p2p.offer'].result.parse({
    association: '00000000-0000-4000-8000-000000000001',
    sdp: answer
  })
  await callerPeer.setRemoteDescription({ type: 'answer', sdp: offerResult.sdp })

  const pumpController = new AbortController()
  const pumpSignal = AbortSignal.any([signal, pumpController.signal])
  const pumpPromise = pumpCandidates(callerNeg, answererNeg, pumpSignal)
  const streamsPromise = Promise.all([callerStreamPromise, answererStreamPromise])
  try {
    const [callerStream, answererStream] = await Promise.race([streamsPromise, pumpPromise.then(() => streamsPromise)])
    return { callerNative, callerPeer, callerStream, answererStream }
  } catch (error) {
    void streamsPromise.catch(() => {})
    callerPeer.close()
    throw error
  } finally {
    pumpController.abort()
    await pumpPromise.catch(() => {})
  }
}

describe('answerP2p with @webrtc-node/webrtc', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()!
      await cleanup()
    }
  })

  it('validates SDP/ICE schemas and transfers 8 MiB bidirectionally with exact byte fidelity', async () => {
    const controller = new AbortController()
    const pair = await establishPair(controller.signal)
    cleanups.push(async () => {
      controller.abort()
      await pair.callerStream.close()
      await pair.answererStream.close()
      pair.callerPeer.close()
    })

    const callerCollector = createCollector(pair.callerStream)
    const answererCollector = createCollector(pair.answererStream)
    const c2a = randomBytes(4 * 1024 * 1024)
    const a2c = randomBytes(4 * 1024 * 1024)

    const [gotA2c, gotC2a] = await Promise.all([
      callerCollector.readExact(a2c.byteLength),
      answererCollector.readExact(c2a.byteLength),
      sendAll(pair.callerStream, c2a),
      sendAll(pair.answererStream, a2c)
    ])

    expect(sha256(gotC2a)).toBe(sha256(c2a))
    expect(sha256(gotA2c)).toBe(sha256(a2c))
  }, 30_000)

  it('closes an extra inbound channel while keeping the accepted stream usable', async () => {
    const controller = new AbortController()
    const pair = await establishPair(controller.signal)
    cleanups.push(async () => {
      controller.abort()
      await pair.callerStream.close()
      await pair.answererStream.close()
      pair.callerPeer.close()
    })

    const extra = pair.callerNative.createDataChannel('extra', { ordered: true })
    const extraClosed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Extra channel did not close')), 5_000)
      extra.addEventListener('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    await extraClosed

    const probe = randomBytes(64 * 1024)
    const collector = createCollector(pair.answererStream)
    const [received] = await Promise.all([collector.readExact(probe.byteLength), sendAll(pair.callerStream, probe)])
    expect(sha256(received)).toBe(sha256(probe))
  }, 15_000)

  it('rejects a malformed offer with P2pSignalError and allows a fresh attempt', async () => {
    const controller = new AbortController()
    let accepted = false
    await expect(
      answerP2p(
        'not-valid-sdp',
        localStun,
        makeLogger(),
        controller.signal,
        () => {
          accepted = true
        },
        () => {}
      )
    ).rejects.toThrow(P2pSignalError)
    expect(accepted).toBe(false)

    const retryController = new AbortController()
    const pair = await establishPair(retryController.signal)
    cleanups.push(async () => {
      retryController.abort()
      await pair.callerStream.close()
      await pair.answererStream.close()
      pair.callerPeer.close()
    })

    const probe = randomBytes(1024)
    const collector = createCollector(pair.answererStream)
    const [received] = await Promise.all([collector.readExact(probe.byteLength), sendAll(pair.callerStream, probe)])
    expect(sha256(received)).toBe(sha256(probe))
  }, 15_000)

  it('rejects a pre-aborted AbortSignal without admitting a stream', async () => {
    const controller = new AbortController()
    controller.abort(new Error('already aborted'))
    let accepted = false
    await expect(
      answerP2p(
        'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
        localStun,
        makeLogger(),
        controller.signal,
        () => {
          accepted = true
        },
        () => {}
      )
    ).rejects.toThrow('already aborted')
    expect(accepted).toBe(false)
  })

  it('cancels cleanly during negotiation without admitting a late channel', async () => {
    const { RTCPeerConnection } = await import('@webrtc-node/webrtc')
    const callerNative = new RTCPeerConnection({ iceServers: [{ urls: localStun }] })
    const callerPeer = callerNative as unknown as P2pPeer
    const callerNeg = new P2pNegotiation(callerPeer)
    const callerChannel = callerNative.createDataChannel(p2pLabel, { ordered: true, protocol: p2pLabel })
    let callerOpened = false
    callerChannel.addEventListener('open', () => {
      callerOpened = true
    })
    const controller = new AbortController()
    cleanups.push(() => {
      controller.abort()
      callerPeer.close()
    })

    const offerSdp = await callerNeg.describe(await callerPeer.createOffer())
    let accepted = false
    const { answer, negotiation: answererNeg } = await answerP2p(
      offerSdp,
      localStun,
      makeLogger(),
      controller.signal,
      (stream) => {
        accepted = true
        void stream.close()
      },
      () => {}
    )

    await callerPeer.setRemoteDescription({ type: 'answer', sdp: answer })
    controller.abort(new Error('cancelled during negotiation'))

    // Keep forwarding candidates for 150 ms after delivering a caller candidate (~23 ms loopback setup).
    let forwardedCallerCandidates = 0
    let settleUntil: number | undefined
    while (settleUntil === undefined || Date.now() < settleUntil) {
      const fromCaller = callerNeg.takeCandidates()
      if (fromCaller.length > 0) {
        forwardedCallerCandidates += fromCaller.filter((candidate) => candidate !== null).length
        if (forwardedCallerCandidates > 0 && settleUntil === undefined) {
          settleUntil = Date.now() + 150
        }
        try {
          await answererNeg.addCandidates(fromCaller)
        } catch {
          // Expected when the answerer peer is already closed.
        }
      }
      const fromAnswerer = answererNeg.takeCandidates()
      if (fromAnswerer.length > 0) {
        try {
          await callerNeg.addCandidates(fromAnswerer)
        } catch {
          // Expected when a peer is already closed.
        }
      }
      await delay(15)
    }

    expect(forwardedCallerCandidates).toBeGreaterThan(0)
    expect(callerOpened).toBe(false)
    expect(accepted).toBe(false)
  }, 10_000)

  it('handles duplicate stream and peer close idempotently and survives 5 sequential reconnects', async () => {
    for (let i = 0; i < 5; i++) {
      const controller = new AbortController()
      const pair = await establishPair(controller.signal)
      const payload = randomBytes(16 * 1024)
      const collector = createCollector(pair.answererStream)
      const [received] = await Promise.all([
        collector.readExact(payload.byteLength),
        sendAll(pair.callerStream, payload)
      ])
      expect(sha256(received)).toBe(sha256(payload))

      await pair.callerStream.close()
      await pair.callerStream.close()
      await pair.answererStream.close()
      await pair.answererStream.close()
      pair.callerPeer.close()
      pair.callerPeer.close()
      controller.abort()
    }
  }, 30_000)

  it('releases parent callbacks and negotiation for GC after detachSignaling while P2P remains usable', async () => {
    async function establishAndDetach(signal: AbortSignal) {
      const parentToken = { label: 'closed-relay-parent' }
      const weakParent = new WeakRef(parentToken)
      const { RTCPeerConnection } = await import('@webrtc-node/webrtc')
      const callerNative = new RTCPeerConnection({ iceServers: [{ urls: localStun }] })
      const callerPeer = callerNative as unknown as P2pPeer
      const callerNeg = new P2pNegotiation(callerPeer)
      const callerChannel = callerNative.createDataChannel(p2pLabel, { ordered: true, protocol: p2pLabel })
      const callerStreamPromise = openP2pDataChannel(
        callerChannel as unknown as Parameters<typeof openP2pDataChannel>[0],
        callerPeer,
        makeLogger().forComponent('remote-p2p'),
        'outbound',
        signal
      )

      const offerSdp = await callerNeg.describe(await callerPeer.createOffer())
      let resolveAnswererStream!: (stream: P2pDataStream) => void
      let rejectAnswererStream!: (error: unknown) => void
      const answererStreamPromise = new Promise<P2pDataStream>((resolve, reject) => {
        resolveAnswererStream = resolve
        rejectAnswererStream = reject
      })

      const { answer, negotiation, detachSignaling } = await answerP2p(
        offerSdp,
        localStun,
        makeLogger(),
        signal,
        (stream) => {
          if (parentToken.label) resolveAnswererStream(stream)
        },
        (error) => {
          if (parentToken.label) rejectAnswererStream(error)
        }
      )
      const weakNegotiation = new WeakRef(negotiation)
      await callerPeer.setRemoteDescription({ type: 'answer', sdp: answer })

      const pumpController = new AbortController()
      const pumpSignal = AbortSignal.any([signal, pumpController.signal])
      const pumpPromise = pumpCandidates(callerNeg, negotiation, pumpSignal)
      const streamsPromise = Promise.all([callerStreamPromise, answererStreamPromise])
      try {
        const [callerStream, answererStream] = await Promise.race([
          streamsPromise,
          pumpPromise.then(() => streamsPromise)
        ])
        detachSignaling()
        return { callerNative, callerPeer, callerStream, answererStream, weakParent, weakNegotiation }
      } finally {
        pumpController.abort()
        await pumpPromise.catch(() => {})
      }
    }

    const controller = new AbortController()
    const pair = await establishAndDetach(controller.signal)
    cleanups.push(async () => {
      controller.abort()
      await pair.callerStream.close()
      await pair.answererStream.close()
      pair.callerPeer.close()
    })

    await collectRefs(pair.weakParent, pair.weakNegotiation)
    expect({
      parent: pair.weakParent.deref(),
      negotiation: pair.weakNegotiation.deref()
    }).toEqual({ parent: undefined, negotiation: undefined })

    const probe = randomBytes(32 * 1024)
    const collector = createCollector(pair.answererStream)
    const [received] = await Promise.all([collector.readExact(probe.byteLength), sendAll(pair.callerStream, probe)])
    expect(sha256(received)).toBe(sha256(probe))

    const extra = pair.callerNative.createDataChannel('extra', { ordered: true })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Extra channel did not close')), 5_000)
      extra.addEventListener('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })

    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Answerer stream did not close on abort')), 5_000)
      pair.answererStream.addEventListener('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    controller.abort()
    await closed
  }, 20_000)
})
