import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { type AcpSessionEvents, connectAcpStdio } from '@cherrystudio/agent-runtime-acp/v1'
import { createQwenAcpAdapter } from '@cherrystudio/agent-runtime-qwen-acp'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.()
  }
})

async function createQwenFixture(
  onPrompt?: (info: {
    id: number | string
    params: { sessionId: string }
    emit: (frame: object) => void
  }) => Promise<void> | void
) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => {
    stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }
  const promptRequests: Array<{ id: number | string; params: { sessionId: string } }> = []
  let activeSessionId = 'qwen-session-1'

  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      if (!line) continue
      const frame = JSON.parse(line) as { id?: number | string; method?: string; params?: { sessionId?: string } }
      if (frame.method === 'initialize' && frame.id !== undefined) {
        emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (frame.method === 'session/new' && frame.id !== undefined) {
        emit({ id: frame.id, result: { sessionId: activeSessionId } })
      } else if (frame.method === 'session/prompt' && frame.id !== undefined) {
        const record = { id: frame.id, params: { sessionId: frame.params?.sessionId ?? activeSessionId } }
        promptRequests.push(record)
        if (onPrompt) {
          void onPrompt({ ...record, emit })
        } else {
          emit({
            id: frame.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } }
          })
        }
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
    clientInfo: { name: 'cherry-test', version: '0.0.0' },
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
  const session = await agent.create({ cwd: '/tmp/qwen-fixture', mcpServers: [] }, async () => {})
  return {
    client,
    session,
    emit,
    setNextSessionId: (next: string) => {
      activeSessionId = next
    },
    runPrompt: (text: string) =>
      session.acp.runPrompt({
        inputId: runtimeId<'input'>(`input-${Math.random()}`),
        content: [{ type: 'text', text }]
      }),
    pushSuggestion: (params: unknown) =>
      emit({
        method: 'qwen/notify/session/prompt-suggestion',
        params
      }),
    promptRequests
  }
}

describe('Qwen ACP prompt suggestions', () => {
  it('resolves when notification arrives after predictPrompt waits, even with standard response usage', async () => {
    const fixture = await createQwenFixture()
    await fixture.runPrompt('hello')

    const pending = fixture.session.acp.predictPrompt!(new AbortController().signal)
    fixture.pushSuggestion({
      v: 1,
      sessionId: 'qwen-session-1',
      suggestion: '  Run the vitest suite  ',
      promptId: 'qwen-session-1########1'
    })

    await expect(pending).resolves.toBe('Run the vitest suite')
  })

  it('caches suggestions that arrive after end_turn before predictPrompt is called', async () => {
    const fixture = await createQwenFixture()
    await fixture.runPrompt('hello')

    fixture.pushSuggestion({
      v: 1,
      sessionId: 'qwen-session-1',
      suggestion: 'Check build output',
      promptId: 'p-1'
    })
    await new Promise((r) => setTimeout(r, 10))

    await expect(fixture.session.acp.predictPrompt!(new AbortController().signal)).resolves.toBe('Check build output')
  })

  it('ignores wrong sessionId, malformed payloads, and duplicate promptId without breaking the stream', async () => {
    const fixture = await createQwenFixture()
    await fixture.runPrompt('hello')

    // Wrong session & malformed payloads should be ignored cleanly.
    fixture.pushSuggestion({ v: 1, sessionId: 'other-session', suggestion: 'wrong session', promptId: 'p-wrong' })
    fixture.pushSuggestion({ sessionId: 123, suggestion: null })
    fixture.pushSuggestion({ v: 1, sessionId: 'qwen-session-1', suggestion: '   ', promptId: 'p-empty' })
    fixture.pushSuggestion('not-an-object')

    const first = fixture.session.acp.predictPrompt!(new AbortController().signal)
    fixture.pushSuggestion({ v: 1, sessionId: 'qwen-session-1', suggestion: 'First real suggestion', promptId: 'p-1' })
    await expect(first).resolves.toBe('First real suggestion')

    // Next turn with duplicate promptId from earlier turn must not resolve stale text.
    await fixture.runPrompt('turn 2')
    const second = fixture.session.acp.predictPrompt!(new AbortController().signal)
    fixture.pushSuggestion({ v: 1, sessionId: 'qwen-session-1', suggestion: 'Duplicate old id', promptId: 'p-1' })
    fixture.pushSuggestion({
      v: 1,
      sessionId: 'qwen-session-1',
      suggestion: 'Fresh turn 2 suggestion',
      promptId: 'p-2'
    })
    await expect(second).resolves.toBe('Fresh turn 2 suggestion')
  })

  it('does not arm on cancelled or rejected prompts and clears pending waiters on next prompt, abort, and close', async () => {
    let mode: 'cancelled' | 'error' | 'end_turn' = 'cancelled'
    const fixture = await createQwenFixture(async ({ id, emit }) => {
      if (mode === 'cancelled') {
        emit({ id, result: { stopReason: 'cancelled' } })
      } else if (mode === 'error') {
        emit({ id, error: { code: -32603, message: 'boom' } })
      } else {
        emit({ id, result: { stopReason: 'end_turn' } })
      }
    })

    // Non-end_turn does not wait for suggestions.
    await fixture.runPrompt('cancelled turn')
    await expect(fixture.session.acp.predictPrompt!(new AbortController().signal)).resolves.toBe('')

    // Rejected prompt does not arm prediction.
    mode = 'error'
    await expect(fixture.runPrompt('failed turn')).rejects.toThrow()
    await expect(fixture.session.acp.predictPrompt!(new AbortController().signal)).resolves.toBe('')

    // Starting a new prompt wakes pending waiter with ''.
    mode = 'end_turn'
    await fixture.runPrompt('turn 3')
    const waiterForNextPrompt = fixture.session.acp.predictPrompt!(new AbortController().signal)
    await fixture.runPrompt('turn 4')
    await expect(waiterForNextPrompt).resolves.toBe('')

    // AbortSignal resolves waiter with ''.
    const abortController = new AbortController()
    const abortedWaiter = fixture.session.acp.predictPrompt!(abortController.signal)
    abortController.abort()
    await expect(abortedWaiter).resolves.toBe('')

    // Shutdown/close resolves waiter with ''.
    const closeWaiter = fixture.session.acp.predictPrompt!(new AbortController().signal)
    await fixture.client.shutdown()
    await expect(closeWaiter).resolves.toBe('')
  })

  it('aggregates Qwen agent_message_chunk._meta.usage per turn when PromptResponse omits usage', async () => {
    let turn = 0
    const fixture = await createQwenFixture(async ({ id, params, emit }) => {
      turn++
      if (turn === 1) {
        // Multi-step turn: two LLM calls emitting agent_message_chunk._meta.usage
        emit({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                usage: {
                  inputTokens: 1_000,
                  outputTokens: 20,
                  totalTokens: 1_020,
                  thoughtTokens: 5,
                  cachedReadTokens: 200
                }
              }
            }
          }
        })
        emit({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                usage: {
                  inputTokens: 1_200,
                  outputTokens: 25,
                  totalTokens: 1_225,
                  thoughtTokens: 8,
                  cachedReadTokens: 900
                }
              }
            }
          }
        })
        emit({ id, result: { stopReason: 'end_turn' } })
      } else {
        // Next turn has no chunk usage; must not leak previous turn's chunks
        emit({ id, result: { stopReason: 'end_turn' } })
      }
    })

    // Replayed/idle chunk delivered before any active prompt must be ignored
    fixture.emit({
      method: 'session/update',
      params: {
        sessionId: 'qwen-session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: 9_999, outputTokens: 99, totalTokens: 10_098 } }
        }
      }
    })
    await new Promise((r) => setTimeout(r, 10))

    const first = await fixture.runPrompt('turn 1')
    expect(first.usage).toEqual({
      inputTokens: 2_200,
      outputTokens: 45,
      totalTokens: 2_245,
      thoughtTokens: 13,
      cachedReadTokens: 1_100
    })

    const second = await fixture.runPrompt('turn 2')
    expect(second.usage).toBeUndefined()
  })
})
