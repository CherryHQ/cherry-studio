import type { Logger } from '@libp2p/interface'
import { expect, it } from 'vitest'

import { openP2pDataChannel, p2pLabel, type P2pChannel, type P2pPeer } from '../src/p2p'

function channel(maxRetransmits: number, readyState = 'open'): P2pChannel {
  return {
    label: p2pLabel,
    protocol: p2pLabel,
    ordered: true,
    maxRetransmits,
    maxPacketLifeTime: -1,
    binaryType: 'arraybuffer',
    readyState,
    onmessage: null,
    onopen: null,
    onclose: null,
    onerror: null,
    send() {},
    close() {}
  }
}

const peer = { close() {} } as P2pPeer
const log = Object.assign(() => {}, { trace() {}, error() {}, enabled: false }) as Logger

it('opens a native reliable Android channel using the unset retransmission sentinel', async () => {
  const signal = new AbortController().signal
  const stream = await openP2pDataChannel(channel(-1), peer, log, 'outbound', signal)
  expect(stream.status).toBe('open')
  await stream.close()

  await expect(openP2pDataChannel(channel(0), peer, log, 'inbound', signal)).rejects.toThrow(
    'Unexpected P2P DataChannel'
  )
})

it.each(['onclose', 'onerror'] as const)('rejects a pending open on %s before its deadline', async (event) => {
  const deadline = AbortSignal.timeout(1000)
  const native = channel(-1, 'connecting')
  const opening = openP2pDataChannel(native, peer, log, 'outbound', deadline)
  native[event]?.()

  await expect(opening).rejects.toThrow('P2P DataChannel closed before opening')
  expect(native.onopen).toBeNull()
})

it.each(['closing', 'closed'])('rejects immediately when the native channel is already %s', async (state) => {
  const deadline = AbortSignal.timeout(1000)
  await expect(openP2pDataChannel(channel(-1, state), peer, log, 'outbound', deadline)).rejects.toThrow(
    'P2P DataChannel closed before opening'
  )
})
