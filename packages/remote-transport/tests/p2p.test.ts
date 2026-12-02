import type { Logger } from '@libp2p/interface'
import { expect, it } from 'vitest'

import { openP2pDataChannel, p2pLabel, type P2pChannel, type P2pPeer } from '../src/p2p'

function channel(maxRetransmits: number): P2pChannel {
  return {
    label: p2pLabel,
    protocol: p2pLabel,
    ordered: true,
    maxRetransmits,
    maxPacketLifeTime: -1,
    binaryType: 'arraybuffer',
    readyState: 'open',
    onmessage: null,
    onopen: null,
    onclose: null,
    onerror: null,
    send() {},
    close() {}
  }
}

it('opens a native reliable Android channel using the unset retransmission sentinel', async () => {
  const signal = new AbortController().signal
  const peer = { close() {} } as P2pPeer
  const log = Object.assign(() => {}, { trace() {}, error() {}, enabled: false }) as Logger
  const stream = await openP2pDataChannel(channel(-1), peer, log, 'outbound', signal)
  expect(stream.status).toBe('open')
  await stream.close()

  await expect(openP2pDataChannel(channel(0), peer, log, 'inbound', signal)).rejects.toThrow(
    'Unexpected P2P DataChannel'
  )
})
