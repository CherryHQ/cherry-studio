import { defineExtension, defineTool, type EntryRecord, type SubmissionRecord } from '@earendil-works/pi-durable'
import { obj } from '@earendil-works/pi-schema'
import { expect, it, vi } from 'vitest'

import type { ToolDefinition } from '@cherrystudio/agent-behavior'
import type { Thread } from '@cherrystudio/agent-runtime'

import { conversationId } from '../src/behavior/history'
import { PI_RUN_LIMIT, PI_RUN_LIMIT_MESSAGE } from '../src/behavior/runBudget'
import { submissionState } from '../src/inputLookup'
import { openDurableHarness } from './behaviorHarness'

/**
 * Ported from legacy pi's tests/helpers/runBudget.test.ts (#23227): a root run admits at most PI_RUN_LIMIT
 * approved top-level tool calls and issues at most PI_RUN_LIMIT model requests; budgets reset on the next run.
 */
const call = { name: 'echo', args: {} }
const tool = (run: ToolDefinition['run'] = vi.fn(async () => ({ text: 'echo', isError: false }))): ToolDefinition => ({
  name: 'echo',
  description: 'echo',
  schema: { type: 'object' },
  replay: 'safe',
  executionMode: 'sequential',
  availability: 'all',
  modelOnly: true,
  run
})
const read = (h: Awaited<ReturnType<typeof openDurableHarness>>, thread: Parameters<typeof h.harness.withCall>[0]) =>
  h.harness.withCall(thread, (ports) => ports.ledger.read(thread))

it('admits 20 calls, refuses call 21 before the policy gate, and resets next run', async () => {
  const execute = vi.fn(async () => ({ text: 'echo', isError: false }))
  const before = vi.fn(async () => ({}))
  const h = await openDurableHarness((ports) => {
    ports.tools.register(tool(execute))
    ports.toolGate.register({ before, after: async () => undefined })
  })
  const t = await h.harness.createThread()
  h.harness.script(t, [{ text: '', toolCalls: Array.from({ length: 21 }, () => call) }])
  await h.harness.sendUser(t, 'go')
  await h.harness.settle()
  expect(execute).toHaveBeenCalledTimes(20)
  expect(before.mock.calls.length).toBeLessThanOrEqual(21)
  expect((await read(h, t)).live.runEnd?.outcome).toBe('error')

  h.harness.script(t, [{ text: '', toolCalls: [call] }, { text: 'next' }])
  await h.harness.sendUser(t, 'again')
  await h.harness.settle()
  expect(execute).toHaveBeenCalledTimes(21)
  expect((await read(h, t)).live.runEnd?.outcome).toBe('completed')
  expect(h.errors).toEqual([])
})

it('does not charge gate-denied calls to the admission budget', async () => {
  let seen = 0
  const execute = vi.fn(async () => ({ text: 'echo', isError: false }))
  const h = await openDurableHarness((ports) => {
    ports.tools.register(tool(execute))
    ports.toolGate.register({
      before: async () => (++seen <= 5 ? { block: 'denied' } : {}),
      after: async () => undefined
    })
  })
  const t = await h.harness.createThread()
  h.harness.script(t, [{ text: '', toolCalls: Array.from({ length: 25 }, () => call) }, { text: 'done' }])
  await h.harness.sendUser(t, 'go')
  await h.harness.settle()
  expect(execute).toHaveBeenCalledTimes(20)
  expect((await read(h, t)).live.runEnd?.outcome).toBe('completed')
  expect(h.errors).toEqual([])
})

it('ends a denial-only loop before request 21 and carries the limit error', async () => {
  const seen: number[] = []
  const h = await openDurableHarness((ports) => {
    ports.tools.register(tool())
    ports.toolGate.register({ before: async () => ({ block: 'denied' }), after: async () => undefined })
    ports.requestMeter.register({
      allow: (_thread, requests) => {
        seen.push(requests)
        return { ok: true }
      }
    })
  })
  const t = await h.harness.createThread()
  h.harness.script(
    t,
    Array.from({ length: 21 }, () => ({ text: '', toolCalls: [call] }))
  )
  await h.harness.sendUser(t, 'go')
  await h.harness.settle()
  // The root cap composes before installation policy, so the meter never sees the refused request.
  expect(seen).toEqual(Array.from({ length: PI_RUN_LIMIT }, (_, index) => index))
  expect((await read(h, t)).live.runEnd?.outcome).toBe('error')
  expect(h.errors).toEqual([])
})

it('leaves nested calls uncounted by the admission budget', async () => {
  const echo = vi.fn(async () => ({ output: [{ type: 'text' as const, text: 'echo' }] }))
  const h = await openDurableHarness(
    (ports) => ports.toolGate.register({ before: async () => ({}), after: async () => undefined }),
    [
      defineExtension({
        name: 'nested',
        tools: [
          defineTool({
            name: 'echo',
            description: 'echo',
            parameters: obj({}),
            replay: 'safe',
            execute: echo
          }),
          defineTool({
            name: 'program',
            description: 'Runs echo nested',
            parameters: obj({}),
            replay: 'safe',
            async execute(_args, api, callContext) {
              const result = await api.executeTool('echo', {}, callContext)
              return { output: [{ type: 'text', text: JSON.stringify(result.structuredOutput ?? null) }] }
            }
          })
        ]
      })
    ]
  )
  const t = await h.harness.createThread()
  // Every top-level program call runs one nested echo call; counting nested calls would exhaust the budget.
  h.harness.script(t, [
    { text: '', toolCalls: Array.from({ length: PI_RUN_LIMIT }, () => ({ name: 'program', args: {} })) },
    { text: 'done' }
  ])
  await h.harness.sendUser(t, 'go')
  await h.harness.settle()
  expect(echo).toHaveBeenCalledTimes(PI_RUN_LIMIT)
  expect((await read(h, t)).live.runEnd?.outcome).toBe('completed')
  expect(h.errors).toEqual([])
})

it('settles a run-limit refusal as failed with the run-limit code', () => {
  const refused = {
    role: 'assistant',
    content: [],
    api: 'messages',
    provider: 'test',
    model: 'test',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    timestamp: 1,
    stopReason: 'error',
    errorMessage: `quota exceeded: ${PI_RUN_LIMIT_MESSAGE}`
  }
  const record = {
    id: 1,
    conversationId: conversationId('1' as never),
    type: 'input',
    status: 'done'
  } as SubmissionRecord
  const entry = {
    id: 2,
    conversationId: record.conversationId,
    kind: 'cherry.answer',
    model: [refused]
  } as unknown as EntryRecord
  const state = submissionState({ backendId: 'pi-durable', id: '1' } as unknown as Thread, record, entry)
  expect(state).toMatchObject({
    outcome: 'failed',
    error: { operation: 'input', code: 'run-limit', message: PI_RUN_LIMIT_MESSAGE }
  })
})
