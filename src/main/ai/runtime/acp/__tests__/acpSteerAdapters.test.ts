import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { type AcpSessionEvents, connectAcpStdio } from '@cherrystudio/agent-runtime-acp/v1'
import { antigravitySteersWithPrompt, createAntigravityAdapter } from '@cherrystudio/agent-runtime-antigravity-acp'
import { codeBuddyPreset } from '@cherrystudio/agent-runtime-codebuddy-acp'
import { kiroAcpAdapter } from '@cherrystudio/agent-runtime-kiro-acp'
import { ompAcpAdapter } from '@cherrystudio/agent-runtime-omp-acp'
import { openCodeAcpAdapter } from '@cherrystudio/agent-runtime-opencode-acp'
import { createQwenAcpAdapter } from '@cherrystudio/agent-runtime-qwen-acp'

function rpcError(code: number, message: string) {
  return Object.assign(new Error(message), { code })
}

describe('ACP private steer adapters', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.()
    }
  })

  it('OMP adapter enables _session/steering only when initializeMetadata.steering.supported is true', async () => {
    const unsupported = ompAcpAdapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: 'omp-1',
      currentModel: () => undefined
    })
    expect(unsupported.steer).toBeUndefined()

    const request = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'injected', queue: 'steering' })
      .mockResolvedValueOnce({ outcome: 'promptRequired', queue: 'steering' })
      .mockResolvedValueOnce({ outcome: 'failed', reason: 'queue full' })
      .mockRejectedValueOnce(rpcError(-32601, 'Method not found'))

    const session = ompAcpAdapter.bind!({
      agent: { request },
      agentCapabilities: undefined,
      initializeMetadata: { steering: { supported: true } },
      sessionId: 'omp-2',
      currentModel: () => undefined
    })

    const inputId = runtimeId<'input'>('omp-steer-1')
    const content = [{ type: 'text' as const, text: 'focus on tests' }]

    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'acknowledged',
      inputId,
      facts: ['accepted', 'placed']
    })
    expect(request).toHaveBeenNthCalledWith(1, '_session/steering', { sessionId: 'omp-2', prompt: content })

    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'rejected',
      inputId,
      error: { operation: 'steer', code: 'no-active-turn', message: 'OMP requires a new prompt' }
    })

    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'rejected',
      inputId,
      error: { operation: 'steer', code: 'refused', message: 'queue full' }
    })

    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'rejected',
      inputId,
      error: { operation: 'steer', code: 'refused', message: 'Method not found' }
    })
  })

  it('CodeBuddy adapter routes mid-turn steer through session/steer without underscore', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ steered: true, ownerRequestId: 'req-1' })
      .mockResolvedValueOnce({ steered: false, reason: 'idle' })
      .mockResolvedValueOnce({ steered: false, reason: 'stale' })
      .mockRejectedValueOnce(rpcError(-32601, 'Method not found'))

    const session = codeBuddyPreset.protocol.bind!({
      agent: { request },
      agentCapabilities: undefined,
      sessionId: 'cb-1',
      currentModel: () => undefined
    })

    const inputId = runtimeId<'input'>('cb-steer-1')
    const content = [{ type: 'text' as const, text: 'check imports' }]

    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'acknowledged',
      inputId,
      facts: ['accepted', 'queued']
    })
    expect(request).toHaveBeenNthCalledWith(1, 'session/steer', {
      sessionId: 'cb-1',
      contentBlocks: content,
      clientUserMessageId: inputId
    })

    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'rejected',
      inputId,
      error: { operation: 'steer', code: 'no-active-turn', message: 'CodeBuddy turn is idle' }
    })

    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'rejected',
      inputId,
      error: { operation: 'steer', code: 'refused', message: 'CodeBuddy refused steer (stale)' }
    })

    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'rejected',
      inputId,
      error: { operation: 'steer', code: 'refused', message: 'Method not found' }
    })
  })

  it('Kiro adapter sends text via _session/steer and falls back on multimodal or empty input', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ queued: true })
      .mockRejectedValueOnce(rpcError(-32602, 'Unknown session id'))

    const session = kiroAcpAdapter.bind!({
      agent: { request },
      agentCapabilities: undefined,
      sessionId: 'kiro-1',
      currentModel: () => undefined
    })

    const inputId = runtimeId<'input'>('kiro-steer-1')

    await expect(
      session.steer!.submit({
        inputId,
        content: [
          { type: 'text', text: 'first line' },
          { type: 'text', text: 'second line' }
        ]
      })
    ).resolves.toEqual({
      status: 'acknowledged',
      inputId,
      facts: ['accepted', 'queued']
    })
    expect(request).toHaveBeenNthCalledWith(1, '_session/steer', {
      sessionId: 'kiro-1',
      message: 'first line\nsecond line'
    })

    await expect(
      session.steer!.submit({
        inputId,
        content: [
          { type: 'text', text: 'look at image' },
          { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }
        ]
      })
    ).resolves.toEqual({
      status: 'unsupported',
      inputId,
      error: {
        operation: 'steer',
        code: 'unsupported-content',
        message: 'Kiro steer only supports text content'
      }
    })

    await expect(
      session.steer!.submit({
        inputId,
        content: [{ type: 'text', text: '   ' }]
      })
    ).resolves.toEqual({
      status: 'rejected',
      inputId,
      error: {
        operation: 'steer',
        code: 'empty-input',
        message: 'Kiro steer requires non-empty text'
      }
    })

    await expect(
      session.steer!.submit({
        inputId,
        content: [{ type: 'text', text: 'retry' }]
      })
    ).resolves.toEqual({
      status: 'rejected',
      inputId,
      error: {
        operation: 'steer',
        code: 'refused',
        message: 'Unknown session id'
      }
    })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('Qwen adapter bridges craft/midTurnSendNow + craft/drainMidTurnQueue over wire and handles turn end/refusal', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (frame: object) => {
      stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    }

    let promptId: number | string | undefined
    let drainSeq = 100
    const drainResponses: unknown[] = []
    let mode: 'drain' | 'end-before-drain' | 'refuse-send-now' = 'drain'

    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const frame = JSON.parse(line) as {
          id?: number | string
          method?: string
          params?: { sessionId?: string }
          result?: unknown
        }
        if (frame.method === 'initialize' && frame.id !== undefined) {
          emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (frame.method === 'session/new' && frame.id !== undefined) {
          emit({ id: frame.id, result: { sessionId: 'qwen-wire-1' } })
        } else if (frame.method === 'session/prompt' && frame.id !== undefined) {
          promptId = frame.id
        } else if (frame.method === 'craft/midTurnSendNow' && frame.id !== undefined) {
          if (mode === 'refuse-send-now') {
            emit({ id: frame.id, error: { code: -32601, message: 'Method not found' } })
          } else if (mode === 'end-before-drain') {
            emit({ id: frame.id, result: {} })
            if (promptId !== undefined) emit({ id: promptId, result: { stopReason: 'end_turn' } })
          } else {
            emit({ id: frame.id, result: {} })
            emit({
              id: `drain-${drainSeq++}`,
              method: 'craft/drainMidTurnQueue',
              params: { sessionId: frame.params?.sessionId ?? 'qwen-wire-1' }
            })
          }
        } else if (typeof frame.id === 'string' && frame.id.startsWith('drain-') && 'result' in frame) {
          drainResponses.push(frame.result)
        }
      }
    })

    const events: AcpSessionEvents = {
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

    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'Cherry', version: '1.0.0' },
      backendId: runtimeId<'backend'>('qwen'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: () => {},
      callbacks: {},
      events,
      harness: createQwenAcpAdapter()
    })
    cleanups.push(async () => {
      await client.shutdown().catch(() => {})
    })
    const agent = await client.initialize()
    const session = await agent.create({ cwd: '/repo', mcpServers: [] }, async () => {})

    // Idle session rejects steer immediately.
    await expect(
      session.acp.steer!.submit({
        inputId: runtimeId<'input'>('idle-1'),
        content: [{ type: 'text', text: 'too early' }]
      })
    ).resolves.toEqual({
      status: 'rejected',
      inputId: runtimeId<'input'>('idle-1'),
      error: { operation: 'steer', code: 'no-active-turn', message: 'Qwen turn is not active' }
    })

    // Case 1: Active prompt + drain request acknowledges steer and returns structured content items.
    const prompt1 = session.acp.runPrompt({
      inputId: runtimeId<'input'>('turn-1'),
      content: [{ type: 'text', text: 'start work' }]
    })
    await vi.waitFor(() => expect(promptId).toBeDefined())
    const steer1Id = runtimeId<'input'>('qwen-steer-1')
    const content1 = [{ type: 'text' as const, text: 'skip docs and check tests' }]
    await expect(session.acp.steer!.submit({ inputId: steer1Id, content: content1 })).resolves.toEqual({
      status: 'acknowledged',
      inputId: steer1Id,
      facts: ['accepted', 'placed']
    })
    expect(drainResponses).toEqual([{ items: [{ content: content1 }], hasQueuedPrompt: false }])

    // Empty drain returns empty items cleanly.
    emit({ id: 'drain-empty', method: 'craft/drainMidTurnQueue', params: { sessionId: 'qwen-wire-1' } })
    await vi.waitFor(() => expect(drainResponses).toHaveLength(2))
    expect(drainResponses[1]).toEqual({ items: [], hasQueuedPrompt: false })

    emit({ id: promptId!, result: { stopReason: 'end_turn' } })
    await prompt1

    // Case 2: Turn ends before Qwen sends drain request -> rejects cleanly so host queues follow-up.
    mode = 'end-before-drain'
    promptId = undefined
    const prompt2 = session.acp.runPrompt({
      inputId: runtimeId<'input'>('turn-2'),
      content: [{ type: 'text', text: 'second turn' }]
    })
    await vi.waitFor(() => expect(promptId).toBeDefined())
    const steer2Id = runtimeId<'input'>('qwen-steer-2')
    await expect(
      session.acp.steer!.submit({ inputId: steer2Id, content: [{ type: 'text', text: 'late steer' }] })
    ).resolves.toEqual({
      status: 'rejected',
      inputId: steer2Id,
      error: {
        operation: 'steer',
        code: 'no-active-turn',
        message: 'Qwen turn ended before draining steer input'
      }
    })
    await prompt2

    // Case 3: Older Qwen returning -32601 on craft/midTurnSendNow -> rejected refused.
    mode = 'refuse-send-now'
    promptId = undefined
    const prompt3 = session.acp.runPrompt({
      inputId: runtimeId<'input'>('turn-3'),
      content: [{ type: 'text', text: 'third turn' }]
    })
    await vi.waitFor(() => expect(promptId).toBeDefined())
    const steer3Id = runtimeId<'input'>('qwen-steer-3')
    await expect(
      session.acp.steer!.submit({ inputId: steer3Id, content: [{ type: 'text', text: 'unsupported' }] })
    ).resolves.toEqual({
      status: 'rejected',
      inputId: steer3Id,
      error: {
        operation: 'steer',
        code: 'refused',
        message: 'Method not found'
      }
    })
    emit({ id: promptId!, result: { stopReason: 'end_turn' } })
    await prompt3
  })

  it('Antigravity adapter enables concurrent prompt steering for agy >= 1.5.0 and holds turn until the superseding prompt settles', async () => {
    expect(antigravitySteersWithPrompt({ version: '1.5.24' })).toBe(true)
    expect(antigravitySteersWithPrompt({ version: '1.5.0' })).toBe(true)
    expect(antigravitySteersWithPrompt({ version: 'v1.5.1' })).toBe(true)
    expect(antigravitySteersWithPrompt({ version: 'agy_acp_server_1.5.2' })).toBe(true)
    expect(antigravitySteersWithPrompt({ version: '2.0.0' })).toBe(true)
    expect(antigravitySteersWithPrompt({ version: '1.4.9' })).toBe(false)
    expect(antigravitySteersWithPrompt(undefined)).toBe(false)

    // Older agy < 1.5.0 does not expose steer.
    const legacyIn = new PassThrough()
    const legacyOut = new PassThrough()
    const emitLegacy = (frame: object) => {
      legacyOut.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    }
    legacyIn.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const frame = JSON.parse(line) as { id?: number | string; method?: string }
        if (frame.method === 'initialize' && frame.id !== undefined) {
          emitLegacy({
            id: frame.id,
            result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'agy', version: '1.4.9' } }
          })
        } else if (frame.method === 'session/new' && frame.id !== undefined) {
          emitLegacy({ id: frame.id, result: { sessionId: 'agy-legacy-1' } })
        }
      }
    })
    const emptyEvents: AcpSessionEvents = {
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
    const legacyClient = connectAcpStdio(legacyIn, legacyOut, {
      clientInfo: { name: 'Cherry', version: '1.0.0' },
      backendId: runtimeId<'backend'>('antigravity'),
      closeAndJoin: async () => {
        legacyIn.destroy()
        legacyOut.destroy()
      },
      report: () => {},
      callbacks: {},
      events: emptyEvents,
      harness: createAntigravityAdapter()
    })
    cleanups.push(async () => {
      await legacyClient.shutdown().catch(() => {})
    })
    const legacyAgent = await legacyClient.initialize()
    const legacySession = await legacyAgent.create({ cwd: '/repo', mcpServers: [] }, async () => {})
    expect(legacySession.acp.steer).toBeUndefined()

    // agy >= 1.5.0 steals the turn onto the concurrent steer session/prompt.
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (frame: object) => {
      stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    }
    const promptIds: Array<number | string> = []
    const promptTexts: string[] = []
    const chunks: string[] = []

    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const frame = JSON.parse(line) as {
          id?: number | string
          method?: string
          params?: { prompt?: Array<{ type: string; text?: string }> }
        }
        if (frame.method === 'initialize' && frame.id !== undefined) {
          emit({
            id: frame.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {},
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.24' }
            }
          })
        } else if (frame.method === 'session/new' && frame.id !== undefined) {
          emit({ id: frame.id, result: { sessionId: 'agy-1' } })
        } else if (frame.method === 'session/prompt' && frame.id !== undefined) {
          promptIds.push(frame.id)
          promptTexts.push(frame.params?.prompt?.map((p) => p.text ?? '').join('') ?? '')
        }
      }
    })

    const events: AcpSessionEvents = {
      ...emptyEvents,
      content(_kind, block) {
        if (block.type === 'text') chunks.push(block.text)
      }
    }
    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'Cherry', version: '1.0.0' },
      backendId: runtimeId<'backend'>('antigravity'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: () => {},
      callbacks: {},
      events,
      harness: createAntigravityAdapter()
    })
    cleanups.push(async () => {
      await client.shutdown().catch(() => {})
    })
    const agent = await client.initialize()
    const session = await agent.create({ cwd: '/repo', mcpServers: [] }, async () => {})

    await expect(
      session.acp.steer!.submit({
        inputId: runtimeId<'input'>('agy-idle'),
        content: [{ type: 'text', text: 'too early' }]
      })
    ).resolves.toEqual({
      status: 'rejected',
      inputId: runtimeId<'input'>('agy-idle'),
      error: { operation: 'steer', code: 'no-active-turn', message: 'ACP turn is not active' }
    })

    let turnSettled = false
    const turnPromise = session.acp
      .runPrompt({ inputId: runtimeId<'input'>('agy-turn-1'), content: [{ type: 'text', text: 'initial task' }] })
      .then((outcome) => {
        turnSettled = true
        return outcome
      })
    await vi.waitFor(() => expect(promptIds).toHaveLength(1))

    const steerId = runtimeId<'input'>('agy-steer-1')
    await expect(
      session.acp.steer!.submit({ inputId: steerId, content: [{ type: 'text', text: 'change direction' }] })
    ).resolves.toEqual({
      status: 'acknowledged',
      inputId: steerId,
      facts: ['accepted', 'placed']
    })
    await vi.waitFor(() => expect(promptIds).toHaveLength(2))
    expect(promptTexts).toEqual(['initial task', 'change direction'])

    // Prior prompt settles first while steer prompt continues streaming.
    emit({ id: promptIds[0], result: { stopReason: 'end_turn' } })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(turnSettled).toBe(false)

    emit({
      method: 'session/update',
      params: {
        sessionId: 'agy-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pivoted reply' } }
      }
    })
    await vi.waitFor(() => expect(chunks).toContain('pivoted reply'))
    expect(turnSettled).toBe(false)

    // Completing the superseding steer prompt settles the overall turn.
    emit({ id: promptIds[1], result: { stopReason: 'end_turn' } })
    await expect(turnPromise).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(turnSettled).toBe(true)
  })

  it('OpenCode adapter reports placed when _session/steering injects mid-turn', async () => {
    const request = vi.fn().mockResolvedValueOnce({ outcome: 'injected' })
    const session = openCodeAcpAdapter.bind!({
      agent: { request },
      agentCapabilities: undefined,
      initializeMetadata: { steering: { supported: true } },
      sessionId: 'oc-1',
      currentModel: () => undefined
    })

    const inputId = runtimeId<'input'>('oc-steer-1')
    const content = [{ type: 'text' as const, text: 'pivot now' }]
    await expect(session.steer!.submit({ inputId, content })).resolves.toEqual({
      status: 'acknowledged',
      inputId,
      facts: ['accepted', 'placed']
    })
  })
})
