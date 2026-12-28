import { afterEach, expect, it, vi } from 'vitest'

import type { SecureChannel } from '@cherrystudio/remote-transport'

import { RemoteSessionClient } from '../remoteSessionClient'

function session() {
  const written: { id: string; method: string }[] = []
  const lost = vi.fn()
  let receive: (data: unknown) => void
  const channel: SecureChannel = {
    remoteIdentity: 'host',
    protocolVersion: 1,
    offeredVersions: [1],
    read: () =>
      new Promise((resolve) => {
        receive = resolve
      }),
    async write(data) {
      written.push(data as { id: string; method: string })
    },
    close: async () => {},
    abort: vi.fn()
  }
  const rpc = new RemoteSessionClient(channel, lost)
  return {
    rpc,
    written,
    lost,
    async reply(index: number, result: unknown) {
      receive({ jsonrpc: '2.0', id: written[index].id, result })
      await Promise.resolve()
    }
  }
}
afterEach(() => {
  vi.useRealTimers()
})

it('correlates out-of-order responses and stops the heartbeat when a request times out', async () => {
  vi.useFakeTimers()
  const { rpc, written, lost, reply } = session()
  const start = rpc.start()
  await reply(0, { protocolVersion: 1, heartbeatMs: 20000, limits: {} })
  await start
  const first = rpc.request('connection.ping', { nonce: 'a' })
  const second = rpc.request('connection.ping', { nonce: 'b' })
  const serverTime = new Date().toISOString()
  await reply(2, { nonce: 'b', serverTime })
  await reply(1, { nonce: 'a', serverTime })
  expect(await first).toMatchObject({ nonce: 'a' })
  expect(await second).toMatchObject({ nonce: 'b' })
  await vi.advanceTimersByTimeAsync(20000)
  expect(written.at(-1)?.method).toBe('connection.ping')
  await vi.advanceTimersByTimeAsync(30000)
  expect(lost).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
it('rejects outstanding requests immediately when a desktop disconnects', async () => {
  const { rpc, lost } = session()
  const pending = rpc.request('connection.ping', { nonce: 'a' })
  rpc.close()
  await expect(pending).rejects.toThrow('Disconnected')
  await expect(rpc.request('connection.ping', { nonce: 'b' })).rejects.toThrow('Desktop unavailable')
  expect(lost).toHaveBeenCalledTimes(1)
})

it('allows pairing with an older desktop but requires failure outcomes for Agent requests', async () => {
  const { rpc, reply, written } = session()
  const start = rpc.start()
  await reply(0, { protocolVersion: 1, heartbeatMs: 20000, limits: {} })
  await start
  try {
    const pairing = rpc.request('pairing.get', { claimId: 'claim' })
    await reply(1, { status: 'pending' })
    expect(await pairing).toMatchObject({ status: 'pending' })
    const agents = rpc.request('agent.agents.list', {})
    if (written.length > 2) await reply(2, { items: [], nextCursor: null })
    await expect(agents).rejects.toThrow('agentFailureVersion')
    expect(written).toHaveLength(2)
  } finally {
    rpc.close()
  }
})
