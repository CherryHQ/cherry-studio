import { defineExtension, defineTool, type EntryRecord, type SubmissionRecord } from '@earendil-works/pi-durable'
import { obj } from '@earendil-works/pi-schema'
import { expect, it, vi } from 'vitest'

import type { Thread } from '@cherrystudio/agent-runtime'

import { conversationId } from '../src/behavior/history'
import type { ToolDefinition } from '../src/behavior/ports/harness'
import {
  admitToolCall,
  approveAdmission,
  isRunLimitRefusal,
  PI_RUN_LIMIT,
  PI_RUN_LIMIT_MESSAGE,
  releaseAdmission,
  type RunBudget
} from '../src/behavior/runBudget'
import { readDurableInput, submissionState } from '../src/inputLookup'
import { readDurableReply } from '../src/replyHistory'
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
      allow: (requests) => {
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

it('reserves the last admission before prompting, so a parallel call never prompts past the budget', async () => {
  const execute = vi.fn(async () => ({ text: 'echo', isError: false }))
  const before = vi.fn(async () => {
    // Yield so a concurrently scheduled call could race the approval if admission were checked after it.
    await new Promise((resolve) => setTimeout(resolve, 10))
    return {}
  })
  const h = await openDurableHarness((ports) => {
    ports.tools.register(tool(execute))
    ports.toolGate.register({ before, after: async () => undefined })
  })
  const t = await h.harness.createThread()
  // 19 calls settle first; the last two calls race for the final slot.
  h.harness.script(t, [
    { text: '', toolCalls: Array.from({ length: PI_RUN_LIMIT - 1 }, () => call) },
    { text: '', toolCalls: [call, call] }
  ])
  await h.harness.sendUser(t, 'go')
  await h.harness.settle()
  expect(execute).toHaveBeenCalledTimes(PI_RUN_LIMIT)
  // The losing call is refused before any prompt: gate.before never sees a 21st call.
  expect(before).toHaveBeenCalledTimes(PI_RUN_LIMIT)
  expect((await read(h, t)).live.runEnd?.outcome).toBe('error')
  expect(h.errors).toEqual([])
})

it('keeps admission charges idempotent per native task and releases them on denial', () => {
  const budget: RunBudget = {}
  const run = '1'
  for (let i = 0; i < PI_RUN_LIMIT - 1; i++) expect(admitToolCall(budget, run, `task-${i}`)).toBeUndefined()
  // A crash replay of the same task does not consume the last slot.
  expect(admitToolCall(budget, run, `task-${PI_RUN_LIMIT - 2}`)).toBeUndefined()
  expect(budget.admissions?.[run]).toBe(PI_RUN_LIMIT - 1)
  // Policy denied after the reservation: the slot opens again.
  releaseAdmission(budget, run, 'task-5')
  expect(budget.admissions?.[run]).toBe(PI_RUN_LIMIT - 2)
  expect(budget.reserved?.[run]).not.toContain('task-5')
  expect(admitToolCall(budget, run, 'task-last')).toBeUndefined()
  expect(admitToolCall(budget, run, 'task-replacement')).toBeUndefined()
  expect(admitToolCall(budget, run, 'task-overflow')).toBe(PI_RUN_LIMIT_MESSAGE)
})

it('matches the run-limit refusal bare or with the quota prefix', () => {
  expect(isRunLimitRefusal(PI_RUN_LIMIT_MESSAGE)).toBe(true)
  expect(isRunLimitRefusal(`quota exceeded: ${PI_RUN_LIMIT_MESSAGE}`)).toBe(true)
  expect(isRunLimitRefusal('quota exceeded: some other limit')).toBe(false)
  expect(isRunLimitRefusal(undefined)).toBe(false)
})

it('settles an unanswered capped input as failed with the run-limit code', () => {
  const record = {
    id: 1,
    conversationId: conversationId('1' as never),
    type: 'input',
    status: 'unanswered',
    reason: 'model_error',
    detail: `quota exceeded: ${PI_RUN_LIMIT_MESSAGE}`
  } as SubmissionRecord
  const state = submissionState({ backendId: 'pi-durable', id: '1' } as unknown as Thread, record)
  expect(state).toMatchObject({
    outcome: 'failed',
    error: { operation: 'input', code: 'run-limit', message: PI_RUN_LIMIT_MESSAGE }
  })
})

it('recovers the limit reason from the persisted run refusal when the failure detail keeps the overflow', async () => {
  const record = {
    id: 7,
    conversationId: conversationId('1' as never),
    type: 'input',
    status: 'unanswered',
    reason: 'model_error',
    detail: 'Context overflow: prompt too large',
    runId: 1
  } as SubmissionRecord
  const storage = {
    conversation: async () => ({ owner: undefined }),
    submissionByRequest: async () => record,
    submission: async () => undefined,
    entry: async () => undefined,
    findDocument: async (query: { kind?: string }) => (query.kind === 'cherry.request-meter' ? { id: 99 } : undefined),
    document: async () => ({
      version: 1,
      value: { run: 1, count: PI_RUN_LIMIT, exhausted: { '1': PI_RUN_LIMIT_MESSAGE } }
    })
  }
  const state = await readDurableInput(
    storage as never,
    { backendId: 'pi-durable', id: '1' } as unknown as Thread,
    'input-1' as never
  )
  expect(state).toMatchObject({
    outcome: 'failed',
    error: { operation: 'input', code: 'run-limit', message: PI_RUN_LIMIT_MESSAGE }
  })
})

it('recovers the same run-limit reason through the reply reader used by desktop recovery', async () => {
  // The reply reader classified the same submission without the run-scoped meter, so recovery
  // reported the provider overflow that the cap caused instead of the cap itself (#23227).
  const record = {
    id: 7,
    conversationId: conversationId('1' as never),
    type: 'input',
    status: 'unanswered',
    reason: 'model_error',
    detail: 'Context overflow: prompt too large',
    runId: 1
  } as SubmissionRecord
  const storage = {
    conversation: async () => ({ owner: undefined }),
    submissionByRequest: async () => record,
    submission: async () => undefined,
    entry: async () => undefined,
    findDocument: async (query: { kind?: string }) => (query.kind === 'cherry.request-meter' ? { id: 99 } : undefined),
    document: async () => ({
      version: 1,
      value: { run: 1, count: PI_RUN_LIMIT, exhausted: { '1': PI_RUN_LIMIT_MESSAGE } }
    })
  }
  const reply = await readDurableReply(
    storage as never,
    { backendId: 'pi-durable', id: '1' } as unknown as Thread,
    [{ inputId: 'input-1' as never }]
  )
  expect(reply?.outcome).toMatchObject({
    outcome: 'failed',
    error: { operation: 'input', code: 'run-limit', message: PI_RUN_LIMIT_MESSAGE }
  })
})

it('does not persist exhaustion while a parallel reservation is still pending', () => {
  const budget: RunBudget = {}
  const run = '1'
  for (let i = 0; i < PI_RUN_LIMIT; i++) expect(admitToolCall(budget, run, `task-${i}`)).toBeUndefined()
  // Only task-19 is still awaiting its gate decision.
  for (let i = 0; i < PI_RUN_LIMIT - 1; i++) approveAdmission(budget, run, `task-${i}`)
  // A parallel sibling is refused while task-19 still awaits its gate decision: exhaustion is deferred.
  expect(admitToolCall(budget, run, 'task-sibling')).toBe(PI_RUN_LIMIT_MESSAGE)
  expect(budget.exhausted?.[run]).toBeUndefined()
  expect(budget.deferredRefusal?.[run]).toBe(PI_RUN_LIMIT_MESSAGE)
  // The pending call is denied: its slot opens, the deferred refusal lapses, and the run can spend it.
  releaseAdmission(budget, run, `task-${PI_RUN_LIMIT - 1}`)
  expect(budget.deferredRefusal?.[run]).toBeUndefined()
  expect(admitToolCall(budget, run, 'task-after-denial')).toBeUndefined()
  // Once every admission is approved, the next refusal ends the run.
  for (let i = 0; i < PI_RUN_LIMIT; i++) approveAdmission(budget, run, `task-${i}`)
  approveAdmission(budget, run, 'task-after-denial')
  expect(admitToolCall(budget, run, 'task-over')).toBe(PI_RUN_LIMIT_MESSAGE)
  expect(budget.exhausted?.[run]).toBe(PI_RUN_LIMIT_MESSAGE)
})

it('lets a denied parallel reservation keep the run alive at 19 approved calls', async () => {
  const parallel = (run: ToolDefinition['run']): ToolDefinition => ({ ...tool(run), executionMode: 'parallel' })
  const execute = vi.fn(async () => ({ text: 'echo', isError: false }))
  let prompts = 0
  let denyNext = false
  const h = await openDurableHarness((ports) => {
    ports.tools.register(parallel(execute))
    ports.toolGate.register({
      before: async () => {
        prompts += 1
        if (prompts <= PI_RUN_LIMIT - 1) return {}
        // The last-slot call waits for the user; the user denies it.
        await new Promise((resolve) => setTimeout(resolve, 50))
        denyNext = true
        return { block: 'denied' }
      },
      after: async () => undefined
    })
  })
  const t = await h.harness.createThread()
  // 19 calls settle, then a parallel pair races for the last slot: one prompts and is denied, the other is
  // refused without persisting exhaustion, so the run still finishes instead of ending at 19 approved calls.
  h.harness.script(t, [
    { text: '', toolCalls: Array.from({ length: PI_RUN_LIMIT - 1 }, () => call) },
    { text: '', toolCalls: [call, call] },
    { text: 'done' }
  ])
  await h.harness.sendUser(t, 'go')
  await h.harness.settle()
  expect(denyNext).toBe(true)
  expect(execute).toHaveBeenCalledTimes(PI_RUN_LIMIT - 1)
  expect((await read(h, t)).live.runEnd?.outcome).toBe('completed')
  expect(h.errors).toEqual([])
})

it('keeps a later run failure native when only an earlier run was capped', async () => {
  const record = {
    id: 8,
    conversationId: conversationId('1' as never),
    type: 'input',
    status: 'unanswered',
    reason: 'no_model',
    detail: 'No model configured',
    runId: 2
  } as SubmissionRecord
  const storage = {
    conversation: async () => ({ owner: undefined }),
    submissionByRequest: async () => record,
    submission: async () => undefined,
    entry: async () => undefined,
    findDocument: async (query: { kind?: string }) => (query.kind === 'cherry.request-meter' ? { id: 99 } : undefined),
    document: async () => ({
      version: 1,
      value: { run: 2, count: 3, exhausted: { '1': PI_RUN_LIMIT_MESSAGE } }
    })
  }
  const state = await readDurableInput(
    storage as never,
    { backendId: 'pi-durable', id: '1' } as unknown as Thread,
    'input-2' as never
  )
  expect(state).toMatchObject({
    outcome: 'failed',
    error: { operation: 'input', code: 'no_model', message: 'No model configured' }
  })
})

it('ends the run when an approved parallel batch already spent the last slot', async () => {
  const parallel = (run: ToolDefinition['run']): ToolDefinition => ({ ...tool(run), executionMode: 'parallel' })
  const execute = vi.fn(async () => ({ text: 'echo', isError: false }))
  let prompts = 0
  const h = await openDurableHarness((ports) => {
    ports.tools.register(parallel(execute))
    ports.toolGate.register({
      before: async () => {
        prompts += 1
        if (prompts <= PI_RUN_LIMIT - 1) return {}
        // The last-slot call waits for the user; the user approves it. Its sibling was refused meanwhile,
        // so the settled batch has already spent the budget: the run must end, not complete.
        await new Promise((resolve) => setTimeout(resolve, 50))
        return {}
      },
      after: async () => undefined
    })
  })
  const t = await h.harness.createThread()
  h.harness.script(t, [
    { text: '', toolCalls: Array.from({ length: PI_RUN_LIMIT - 1 }, () => call) },
    { text: '', toolCalls: [call, call] },
    { text: 'done' }
  ])
  await h.harness.sendUser(t, 'go')
  await h.harness.settle()
  expect(execute).toHaveBeenCalledTimes(PI_RUN_LIMIT)
  expect((await read(h, t)).live.runEnd?.outcome).toBe('error')
  expect(h.errors).toEqual([])
})
