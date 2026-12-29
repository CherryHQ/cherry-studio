import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'

import { expect, it } from 'vitest'

import { connectAcpManagementStdio } from '../src/v1'

function createRawAcpPeer(
  onRequest: (message: {
    id: number | string
    method: string
    params?: Record<string, unknown>
  }) => Record<string, unknown>
) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const requests: Array<{ method: string; params?: Record<string, unknown> }> = []
  const lines = createInterface({ input: stdin, crlfDelay: Infinity })
  lines.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const message = JSON.parse(trimmed) as { id?: number | string; method?: string; params?: Record<string, unknown> }
    if (message.id === undefined || !message.method) return
    requests.push({ method: message.method, params: message.params })
    const reply = onRequest({ id: message.id, method: message.method, params: message.params })
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\n')
  })
  return {
    stdin,
    stdout,
    requests,
    close: () => {
      lines.close()
      stdin.end()
      stdout.end()
    }
  }
}

it('exposes forkSession when raw initialize advertises sessionCapabilities.fork and invokes session/fork', async () => {
  const peer = createRawAcpPeer((req) => {
    if (req.method === 'initialize') {
      return {
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              resume: {},
              close: {},
              fork: {}
            }
          },
          authMethods: []
        }
      }
    }
    if (req.method === 'session/fork') {
      return { result: { sessionId: 'forked-acp-session' } }
    }
    if (req.method === 'session/close') {
      return { result: {} }
    }
    return { error: { code: -32601, message: 'Method not found' } }
  })

  const client = connectAcpManagementStdio(peer.stdin, peer.stdout, { name: 'test', version: '1.0.0' })
  try {
    const agent = await client.initialize()
    expect(agent.forkSession).toBeTypeOf('function')
    const forked = await agent.forkSession!('/repo/child', 'source-acp-session')
    expect(forked.sessionId).toBe('forked-acp-session')
    expect(peer.requests).toContainEqual({
      method: 'session/fork',
      params: { sessionId: 'source-acp-session', cwd: '/repo/child', mcpServers: [] }
    })
    await forked.closeSession?.()
    expect(peer.requests).toContainEqual({
      method: 'session/close',
      params: { sessionId: 'forked-acp-session' }
    })
  } finally {
    client.close()
    peer.close()
  }
})

it('omits forkSession when initialize omits sessionCapabilities.fork', async () => {
  const peer = createRawAcpPeer((req) => {
    if (req.method === 'initialize') {
      return {
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              list: {},
              resume: {},
              close: {}
            }
          },
          authMethods: []
        }
      }
    }
    return { error: { code: -32601, message: 'Method not found' } }
  })

  const client = connectAcpManagementStdio(peer.stdin, peer.stdout, { name: 'test', version: '1.0.0' })
  try {
    const agent = await client.initialize()
    expect(agent.forkSession).toBeUndefined()
  } finally {
    client.close()
    peer.close()
  }
})
