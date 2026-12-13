import { PassThrough } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { connectAcpStdio, type AcpBackgroundTask, type AcpDesktopEvents } from '@cherrystudio/agent-runtime-acp/v1'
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
    const events: AcpDesktopEvents = {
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
})
