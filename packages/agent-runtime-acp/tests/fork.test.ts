import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'

import { expect, it } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'

import { connectAcpManagementStdio, connectAcpStdio, type AcpSessionEvents } from '../src/v1'

function createRawAcpPeer(
  onRequest: (
    message: {
      id: number | string
      method: string
      params?: Record<string, unknown>
    },
    notify: (method: string, params: Record<string, unknown>) => void
  ) => Record<string, unknown>
) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const requests: Array<{ method: string; params?: Record<string, unknown> }> = []
  const notify = (method: string, params: Record<string, unknown>) => {
    stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }
  const lines = createInterface({ input: stdin, crlfDelay: Infinity })
  lines.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const message = JSON.parse(trimmed) as { id?: number | string; method?: string; params?: Record<string, unknown> }
    if (message.id === undefined || !message.method) return
    requests.push({ method: message.method, params: message.params })
    const reply = onRequest({ id: message.id, method: message.method, params: message.params }, notify)
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\n')
  })
  return {
    stdin,
    stdout,
    requests,
    notify,
    close: () => {
      lines.close()
      stdin.end()
      stdout.end()
    }
  }
}

function noopEvents(): AcpSessionEvents {
  return {
    opened() {},
    content() {},
    tool() {},
    plan() {},
    title() {},
    notice() {},
    usage() {},
    commands() {},
    options() {},
    compaction() {}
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
    expect(agent.forkCapabilities).toEqual({
      supported: true,
      additionalDirectories: false,
      systemPrompt: false,
      systemPromptOverride: false
    })
    expect(agent.forkSession).toBeTypeOf('function')
    // Unadvertised additionalDirectories and systemPrompt are stripped from wire params.
    const forked = await agent.forkSession!('/repo/child', 'source-acp-session', {
      additionalDirectories: ['/extra'],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'be concise' }] }
    })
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

it('forwards capability-gated additionalDirectories, systemPrompt, cursorId, and opaque _meta on session/fork', async () => {
  const peer = createRawAcpPeer((req) => {
    if (req.method === 'initialize') {
      return {
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              additionalDirectories: {},
              systemPrompt: {},
              fork: { _meta: { vendor: { turnFork: true } } }
            }
          },
          authMethods: []
        }
      }
    }
    if (req.method === 'session/fork') {
      return { result: { sessionId: 'forked-rich-session' } }
    }
    return { error: { code: -32601, message: 'Method not found' } }
  })

  const client = connectAcpManagementStdio(peer.stdin, peer.stdout, { name: 'test', version: '1.0.0' })
  try {
    const agent = await client.initialize()
    expect(agent.forkCapabilities).toEqual({
      supported: true,
      additionalDirectories: true,
      systemPrompt: true,
      systemPromptOverride: false,
      meta: { vendor: { turnFork: true } }
    })
    const forked = await agent.forkSession!('/repo/child', 'source-acp-session', {
      additionalDirectories: ['/repo/shared'],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Stay focused' }] },
      cursorId: 'cur-after-1',
      meta: { vendor: { turnId: 'turn-1' } }
    })
    expect(forked.sessionId).toBe('forked-rich-session')
    expect(peer.requests).toContainEqual({
      method: 'session/fork',
      params: {
        sessionId: 'source-acp-session',
        cwd: '/repo/child',
        mcpServers: [],
        additionalDirectories: ['/repo/shared'],
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Stay focused' }] },
        cursorId: 'cur-after-1',
        _meta: { vendor: { turnId: 'turn-1' } }
      }
    })
  } finally {
    client.close()
    peer.close()
  }
})

it('rejects session/fork with -32602 when harness validateForkRequest rejects unsupported vendor _meta', async () => {
  const peer = createRawAcpPeer((req) => {
    if (req.method === 'initialize') {
      return {
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { fork: {} }
          },
          authMethods: []
        }
      }
    }
    return { error: { code: -32601, message: 'Method not found' } }
  })

  const client = connectAcpManagementStdio(peer.stdin, peer.stdout, { name: 'test', version: '1.0.0' }, undefined, {
    harness: {
      validateForkRequest: (caps, meta) =>
        meta?.vendor && !caps.meta?.vendor ? 'Vendor fork extension not advertised' : undefined
    }
  })
  try {
    const agent = await client.initialize()
    await expect(
      agent.forkSession!('/repo/child', 'source-acp-session', {
        meta: { vendor: { turnId: 'turn-1' } }
      })
    ).rejects.toMatchObject({ code: -32602 })
    expect(peer.requests.some((req) => req.method === 'session/fork')).toBe(false)
  } finally {
    client.close()
    peer.close()
  }
})

it('tracks post-assistant forkable cursor_update frames, resets per turn, and supports live session/fork without noise', async () => {
  let promptCount = 0
  const reportedErrors: unknown[] = []
  const peer = createRawAcpPeer((req, notify) => {
    if (req.method === 'initialize') {
      return {
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              close: {},
              additionalDirectories: {},
              fork: {}
            }
          },
          authMethods: []
        }
      }
    }
    if (req.method === 'session/new') {
      return { result: { sessionId: 'live-src-session' } }
    }
    if (req.method === 'session/prompt') {
      promptCount++
      const sid = String(req.params?.sessionId)
      if (promptCount === 1) {
        // Pre-turn user_message cursor must not be selected over post-assistant cursor.
        notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'cursor_update',
            cursorId: 'cur-before-user-1',
            anchor: { type: 'user_message', messageId: 'u-1', position: 'before' },
            capabilities: { fork: {} }
          }
        })
        // First emit post-assistant cursor without capabilities, then patch capabilities.fork.
        notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'cursor_update',
            cursorId: 'cur-after-agent-1',
            anchor: { type: 'agent_message', messageId: 'a-1', position: 'after' }
          }
        })
        notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'cursor_update',
            cursorId: 'cur-after-agent-1',
            capabilities: { fork: {} }
          }
        })
      } else if (promptCount === 2) {
        // Turn 2 only emits a 'before' user cursor, so readForkCursor must return undefined.
        notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'cursor_update',
            cursorId: 'cur-before-user-2',
            anchor: { type: 'user_message', messageId: 'u-2', position: 'before' },
            capabilities: { fork: {} }
          }
        })
      }
      return { result: { stopReason: 'end_turn' } }
    }
    if (req.method === 'session/fork') {
      // Emit a transient update for the newly forked session before returning.
      notify('session/update', {
        sessionId: 'live-forked-session',
        update: { sessionUpdate: 'available_commands_update', availableCommands: [] }
      })
      return { result: { sessionId: 'live-forked-session' } }
    }
    if (req.method === 'session/close') {
      return { result: {} }
    }
    return { error: { code: -32601, message: 'Method not found' } }
  })

  const runtime = connectAcpStdio(peer.stdin, peer.stdout, {
    backendId: runtimeId<'backend'>('test-acp'),
    clientInfo: { name: 'test', version: '1.0.0' },
    callbacks: {},
    events: noopEvents(),
    closeAndJoin: async () => peer.close(),
    report: (error) => reportedErrors.push(error)
  })
  try {
    const initialized = await runtime.initialize()
    const initReq = peer.requests.find((req) => req.method === 'initialize')
    expect(initReq?.params).toMatchObject({
      clientCapabilities: { session: { cursors: {} } }
    })
    const handle = await initialized.create({ cwd: '/repo', mcpServers: [] }, async () => {})

    await handle.acp.runPrompt({
      inputId: runtimeId<'input'>('turn-1'),
      content: [{ type: 'text', text: 'first' }]
    })
    expect(handle.acp.readForkCursor?.()).toBe('cur-after-agent-1')

    await handle.acp.runPrompt({
      inputId: runtimeId<'input'>('turn-2'),
      content: [{ type: 'text', text: 'second' }]
    })
    expect(handle.acp.readForkCursor?.()).toBeUndefined()

    expect(initialized.fork).toBeTypeOf('function')
    const forked = await initialized.fork!('/repo/child', 'live-src-session', {
      additionalDirectories: ['/repo/extra'],
      cursorId: 'cur-after-agent-1'
    })
    expect(forked.sessionId).toBe('live-forked-session')
    expect(peer.requests).toContainEqual({
      method: 'session/fork',
      params: {
        sessionId: 'live-src-session',
        cwd: '/repo/child',
        mcpServers: [],
        additionalDirectories: ['/repo/extra'],
        cursorId: 'cur-after-agent-1'
      }
    })
    expect(peer.requests).toContainEqual({
      method: 'session/close',
      params: { sessionId: 'live-forked-session' }
    })
    expect(reportedErrors).toEqual([])
  } finally {
    await runtime.shutdown()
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
    expect(agent.forkCapabilities.supported).toBe(false)
    expect(agent.forkSession).toBeUndefined()
  } finally {
    client.close()
    peer.close()
  }
})
