import { PassThrough } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { connectAcpStdio, type AcpBackgroundTask, type AcpSessionEvents } from '@cherrystudio/agent-runtime-acp/v1'
import { codeBuddyPreset } from '@cherrystudio/agent-runtime-codebuddy-acp'

describe('codeBuddyProtocol', () => {
  it('tracks background terminal updates, ignores terminal output chunks, and closes post-settle continuations on session_end / idle state_update', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (...frames: object[]) =>
      stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
    const notify = (update: object) => emit({ method: 'session/update', params: { sessionId: 'cb-1', update } })
    const prompts: Array<string | number> = []

    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const msg = JSON.parse(line) as { id?: string | number; method?: string }
        if (msg.method === 'initialize' && msg.id != null) {
          emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (msg.method === 'session/new' && msg.id != null) {
          emit({ id: msg.id, result: { sessionId: 'cb-1' } })
        } else if (msg.method === 'session/prompt' && msg.id != null) {
          prompts.push(msg.id)
        }
      }
    })

    const nativeTurns: Array<{ state: string }> = []
    const chunks: string[] = []
    const bgSnapshots: Array<readonly AcpBackgroundTask[]> = []
    const events: AcpSessionEvents = {
      opened() {},
      nativeTurn(event) {
        nativeTurns.push({ state: event.state })
        return true
      },
      backgroundTasks(tasks) {
        bgSnapshots.push(tasks)
      },
      content(_kind, part) {
        if (part.type === 'text') chunks.push(part.text)
      },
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
      clientInfo: { name: 'cherry-studio', version: '2.0.0' },
      backendId: runtimeId<'backend'>('codebuddy-code'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error instanceof Error ? error : new Error(String(error))
      },
      callbacks: {},
      events,
      harness: codeBuddyPreset.protocol
    })

    try {
      const session = await (await client.initialize()).create({ cwd: '/repo', mcpServers: [] }, async () => {})
      const p1 = session.acp.runPrompt({
        inputId: runtimeId<'input'>('t1'),
        content: [{ type: 'text', text: 'start background terminal' }]
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))

      notify({ sessionUpdate: 'terminal_output_chunk', terminalId: 'term-1', chunk: 'booting' })
      notify({
        sessionUpdate: 'terminal_update',
        terminalId: 'term-1',
        command: 'pnpm dev',
        _meta: { 'codebuddy.ai': { background: true } }
      })
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running' } })
      emit({ id: prompts[0], result: { stopReason: 'end_turn' } })
      await p1
      expect(bgSnapshots.at(-1)).toEqual([{ id: 'term-1', type: 'local_bash', description: 'pnpm dev' }])

      // First post-settle continuation closed by session_end.
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wake 1' } })
      notify({
        sessionUpdate: 'terminal_update',
        terminalId: 'term-1',
        exitStatus: { exitCode: 0 },
        _meta: { 'codebuddy.ai': { background: true, end: true } }
      })
      notify({ sessionUpdate: 'session_end' })
      await vi.waitFor(() => expect(nativeTurns).toEqual([{ state: 'started' }, { state: 'finished' }]))
      expect(bgSnapshots.at(-1)).toEqual([])

      // Second post-settle continuation closed by state_update(idle).
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wake 2' } })
      notify({ sessionUpdate: 'state_update', state: { state: 'idle' } })
      await vi.waitFor(() =>
        expect(nativeTurns).toEqual([
          { state: 'started' },
          { state: 'finished' },
          { state: 'started' },
          { state: 'finished' }
        ])
      )

      // Third post-settle continuation closed by session_info_update(_meta['codebuddy.ai/agentPhase']: idle).
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wake 3' } })
      notify({ sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/agentPhase': { phase: 'idle' } } })
      await vi.waitFor(() =>
        expect(nativeTurns).toEqual([
          { state: 'started' },
          { state: 'finished' },
          { state: 'started' },
          { state: 'finished' },
          { state: 'started' },
          { state: 'finished' }
        ])
      )
      expect(chunks).toEqual(['Running', 'Wake 1', 'Wake 2', 'Wake 3'])
    } finally {
      await client.shutdown()
    }
  })

  it('aggregates CodeBuddy usage_update._meta.usage per prompt without double-counting duplicate messageIds', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (...frames: object[]) =>
      stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
    const notify = (update: object) => emit({ method: 'session/update', params: { sessionId: 'cb-usage', update } })
    const prompts: Array<string | number> = []

    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const msg = JSON.parse(line) as { id?: string | number; method?: string }
        if (msg.method === 'initialize' && msg.id != null) {
          emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (msg.method === 'session/new' && msg.id != null) {
          emit({ id: msg.id, result: { sessionId: 'cb-usage' } })
        } else if (msg.method === 'session/prompt' && msg.id != null) {
          prompts.push(msg.id)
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
      clientInfo: { name: 'cherry-studio', version: '2.0.0' },
      backendId: runtimeId<'backend'>('codebuddy-code'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error instanceof Error ? error : new Error(String(error))
      },
      callbacks: {},
      events,
      harness: codeBuddyPreset.protocol
    })

    try {
      const session = await (await client.initialize()).create({ cwd: '/repo', mcpServers: [] }, async () => {})
      const p1 = session.acp.runPrompt({
        inputId: runtimeId<'input'>('t1'),
        content: [{ type: 'text', text: 'hello' }]
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))

      // Step 1 usage frame + duplicate messageId that must be deduplicated
      const step1 = {
        sessionUpdate: 'usage_update',
        used: 0,
        size: 0,
        cost: { amount: 1.5, currency: '' },
        _meta: {
          'codebuddy.ai/requestId': 'req-1',
          'codebuddy.ai/messageId': 'msg-1',
          usage: {
            prompt_tokens: 25_799,
            completion_tokens: 10,
            total_tokens: 25_809,
            prompt_cache_hit_tokens: 7_680,
            prompt_cache_miss_tokens: 18_119,
            prompt_cache_write_tokens: 100,
            completion_thinking_tokens: 4,
            prompt_tokens_details: { cached_tokens: 7_680 },
            completion_tokens_details: { reasoning_tokens: 4 }
          }
        }
      }
      notify(step1)
      notify(step1)
      // Step 2 usage frame for the same requestId (multi-step tool turn)
      notify({
        sessionUpdate: 'usage_update',
        used: 0,
        size: 0,
        _meta: {
          'codebuddy.ai/requestId': 'req-1',
          'codebuddy.ai/messageId': 'msg-2',
          usage: {
            prompt_tokens: 26_000,
            completion_tokens: 5,
            total_tokens: 26_005,
            cache_read_input_tokens: 25_600,
            cache_creation_input_tokens: 50,
            completion_tokens_details: { reasoning_tokens: 2 }
          }
        }
      })
      emit({
        id: prompts[0],
        result: { stopReason: 'end_turn', _meta: { 'codebuddy.ai/requestId': 'req-1' } }
      })

      const outcome = await p1
      expect(outcome.usage).toEqual({
        inputTokens: 51_799,
        outputTokens: 15,
        totalTokens: 51_814,
        cachedReadTokens: 33_280,
        cachedWriteTokens: 150,
        thoughtTokens: 6
      })
    } finally {
      await client.shutdown()
    }
  })
})
