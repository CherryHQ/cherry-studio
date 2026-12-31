import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { connectAcpStdio, type AcpSessionEvents } from '@cherrystudio/agent-runtime-acp/v1'
import { copilotAcpAdapter } from '@cherrystudio/agent-runtime-copilot-acp'

describe('copilotProtocol', () => {
  it('converts session-cumulative Copilot PromptResponse.usage into per-turn deltas and handles resets', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    const turnUsages = [
      // Real 3-turn cumulative Copilot progression
      {
        inputTokens: 21_362,
        outputTokens: 6,
        totalTokens: 21_368,
        thoughtTokens: 0,
        cachedReadTokens: 14_848,
        cachedWriteTokens: 0
      },
      {
        inputTokens: 42_859,
        outputTokens: 12,
        totalTokens: 42_871,
        thoughtTokens: 0,
        cachedReadTokens: 35_840,
        cachedWriteTokens: 0
      },
      {
        inputTokens: 64_491,
        outputTokens: 18,
        totalTokens: 64_509,
        thoughtTokens: 0,
        cachedReadTokens: 56_832,
        cachedWriteTokens: 0
      },
      // Repeated cumulative total on a zero-token turn should produce undefined
      {
        inputTokens: 64_491,
        outputTokens: 18,
        totalTokens: 64_509,
        thoughtTokens: 0,
        cachedReadTokens: 56_832,
        cachedWriteTokens: 0
      },
      // Smaller counter (reset or future per-turn Copilot version) falls back to raw usage
      {
        inputTokens: 1_500,
        outputTokens: 10,
        totalTokens: 1_510,
        thoughtTokens: 0,
        cachedReadTokens: 1_000,
        cachedWriteTokens: 0
      }
    ]
    let promptIndex = 0

    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const msg = JSON.parse(line) as { id?: string | number; method?: string }
        if (msg.method === 'initialize' && msg.id != null) {
          emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (msg.method === 'session/new' && msg.id != null) {
          emit({ id: msg.id, result: { sessionId: 'copilot-1' } })
        } else if (msg.method === 'session/prompt' && msg.id != null) {
          const usage = turnUsages[promptIndex++]
          emit({ id: msg.id, result: { stopReason: 'end_turn', usage } })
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
      backendId: runtimeId<'backend'>('copilot'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error instanceof Error ? error : new Error(String(error))
      },
      callbacks: {},
      events,
      harness: copilotAcpAdapter
    })

    try {
      const session = await (await client.initialize()).create({ cwd: '/repo', mcpServers: [] }, async () => {})
      const run = (n: number) =>
        session.acp.runPrompt({
          inputId: runtimeId<'input'>(`t${n}`),
          content: [{ type: 'text', text: `turn ${n}` }]
        })

      expect((await run(1)).usage).toEqual({
        inputTokens: 21_362,
        outputTokens: 6,
        totalTokens: 21_368,
        thoughtTokens: 0,
        cachedReadTokens: 14_848,
        cachedWriteTokens: 0
      })
      expect((await run(2)).usage).toEqual({
        inputTokens: 21_497,
        outputTokens: 6,
        totalTokens: 21_503,
        thoughtTokens: 0,
        cachedReadTokens: 20_992,
        cachedWriteTokens: 0
      })
      expect((await run(3)).usage).toEqual({
        inputTokens: 21_632,
        outputTokens: 6,
        totalTokens: 21_638,
        thoughtTokens: 0,
        cachedReadTokens: 20_992,
        cachedWriteTokens: 0
      })
      expect((await run(4)).usage).toBeUndefined()
      expect((await run(5)).usage).toEqual({
        inputTokens: 1_500,
        outputTokens: 10,
        totalTokens: 1_510,
        thoughtTokens: 0,
        cachedReadTokens: 1_000,
        cachedWriteTokens: 0
      })
    } finally {
      await client.shutdown()
    }
  })
})
