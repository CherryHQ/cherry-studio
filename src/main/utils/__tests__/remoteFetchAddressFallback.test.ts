import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const lookupMock = vi.hoisted(() => vi.fn())

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock
}))

import { fetchRemoteText } from '../remoteFetch'
import { resolveRemoteFetchTarget } from '../remoteUrlSafety'

describe('remoteFetch DNS address fallback', () => {
  const servers: Server[] = []

  beforeEach(() => {
    lookupMock.mockReset()
  })

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  })

  it('falls back to the next validated DNS address when the first connection is refused', async () => {
    const server = createServer((_request, response) => response.end('reachable'))
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo

    lookupMock.mockResolvedValue([
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 }
    ])

    await expect(
      fetchRemoteText(`http://multi-address.example:${port}/article`, { allowPrivateNetwork: true })
    ).resolves.toBe('reachable')
  })

  it('reports a connection failure when every validated address refuses the request', async () => {
    const server = createServer()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    await new Promise<void>((resolve) => server.close(() => resolve()))

    lookupMock.mockResolvedValue([
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 }
    ])

    await expect(
      fetchRemoteText(`http://multi-address.example:${port}/article`, { allowPrivateNetwork: true })
    ).rejects.toMatchObject({
      message: expect.stringContaining('ECONNREFUSED'),
      errors: expect.arrayContaining([expect.objectContaining({ code: 'ECONNREFUSED' })])
    })
  })

  it('keeps only public DNS answers when private network access is not allowed', async () => {
    lookupMock.mockResolvedValue([
      { address: 'fd00::1', family: 6 },
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }
    ])

    await expect(resolveRemoteFetchTarget('http://public.example/article')).resolves.toEqual({
      url: 'http://public.example/article',
      addresses: [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }
      ]
    })
  })
})
