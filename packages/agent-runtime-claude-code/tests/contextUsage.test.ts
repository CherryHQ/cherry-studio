import { randomUUID } from 'node:crypto'

import type { SDKControlGetContextUsageResponse, SDKPartialAssistantMessage } from '@anthropic-ai/claude-agent-sdk'
import { expect, it, vi } from 'vitest'

import { normalizeContextUsage } from '../src/contextUsage'
import { ClaudeOwner } from '../src/owner'
import { observe } from './nativeFixture'
import { wireFixture } from './wireFixture'

const native: SDKControlGetContextUsageResponse = {
  model: 'gateway-model',
  totalTokens: 34087,
  maxTokens: 854560,
  rawMaxTokens: 854560,
  percentage: 4,
  autoCompactThreshold: 821560,
  isAutoCompactEnabled: true,
  categories: [
    { id: 'messages', name: 'Renamed message label', tokens: 34087, kind: 'used', color: '' },
    { id: 'mcp_tools_deferred', name: 'Renamed deferred label', tokens: 50000, kind: 'deferred', color: '' },
    { id: 'autocompact_buffer', name: 'Buffer', tokens: 33000, kind: 'buffer', color: '' }
  ],
  gridRows: [],
  memoryFiles: [],
  agents: [],
  mcpTools: [{ name: 'search', serverName: 'docs', tokens: 50000, isLoaded: false }],
  apiUsage: null
}

it('updates and clears the declared context window only after a confirmed model change', async () => {
  const original = native.model
  const next = 'gateway-model-b'
  const last = 'gateway-model-c'
  let model = original
  let unblock!: () => void
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve
  })
  let block = false
  let entered = false
  const test = await wireFixture({
    model: original,
    contextWindow: { model: original, tokens: 1_000_000 },
    async contextUsage() {
      const reading = { ...native, model }
      if (block) {
        entered = true
        await blocked
      }
      return reading
    }
  })
  try {
    expect(await test.root.contextUsage()).toMatchObject({
      status: 'confirmed',
      value: { model: original, contextWindow: 1_000_000 }
    })
    using control = vi.spyOn(ClaudeOwner.prototype, 'control').mockResolvedValueOnce({
      status: 'unknown',
      error: { operation: 'setModel', code: 'native-error', message: 'Model control was rejected' }
    })
    await expect(test.root.claude.setModel(next, { model: next, tokens: 500_000 })).resolves.toMatchObject({
      status: 'unknown',
      error: { code: 'native-error' }
    })
    expect(await test.root.contextUsage()).toMatchObject({
      status: 'confirmed',
      value: { model: original, contextWindow: 1_000_000 }
    })
    control.mockRestore()

    block = true
    const pending = test.root.contextUsage()
    await expect.poll(() => entered).toBe(true)
    expect(await test.root.claude.setModel(next, { model: next, tokens: 500_000 })).toMatchObject({
      status: 'confirmed'
    })
    model = next
    block = false
    unblock()
    expect(await pending).toMatchObject({ status: 'unknown', error: { code: 'context-changed' } })
    expect(await test.root.contextUsage()).toMatchObject({
      status: 'confirmed',
      value: { model: next, contextWindow: 500_000 }
    })
    expect(await test.root.claude.setModel(last, undefined)).toMatchObject({ status: 'confirmed' })
    const cleared = await test.root.contextUsage()
    expect(cleared).toMatchObject({ status: 'confirmed', value: { model: next } })
    if (cleared.status === 'confirmed') expect(cleared.value).not.toHaveProperty('contextWindow')
    model = last
    const result = await test.root.contextUsage()
    expect(result).toMatchObject({ status: 'confirmed', value: { model: last } })
    if (result.status === 'confirmed') expect(result.value).not.toHaveProperty('contextWindow')
  } finally {
    unblock()
    await test.close()
  }
})

it('discards an in-flight context read after switching back to the startup model', async () => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  let readingStarted = false
  const test = await wireFixture({
    model: 'model-a',
    async contextUsage() {
      readingStarted = true
      await blocked
      return { ...native, model: 'model-b' }
    }
  })
  try {
    await expect(test.root.claude.setModel('model-b')).resolves.toMatchObject({ status: 'confirmed' })
    const reading = test.root.contextUsage()
    await expect.poll(() => readingStarted).toBe(true)
    await expect(test.root.claude.setModel('model-a')).resolves.toMatchObject({ status: 'confirmed' })
    release()
    await expect(reading).resolves.toMatchObject({ status: 'unknown', error: { code: 'context-changed' } })
    await test.view.subscription.drain()
    expect(test.view.snapshot.contextUsage).not.toMatchObject({ value: { model: 'model-b' } })
  } finally {
    release()
    await test.close()
  }
})

it('keeps the full gateway window separate from the native compaction threshold and unknown free capacity', () => {
  const usage = normalizeContextUsage(native, 1000000)
  expect(usage).toMatchObject({
    contextWindow: 1000000,
    used: { tokens: 34087, precision: 'estimated' },
    reserved: { tokens: 33000 }
  })
  expect(usage.free).toBeUndefined()
  expect(usage.breakdown).toMatchObject({
    coverage: 'complete',
    categories: [
      { key: 'messages', occupancy: 'included' },
      { key: 'mcp-tools', occupancy: 'deferred' }
    ]
  })
  expect(usage.resources).toMatchObject([{ category: 'mcp-tools', state: 'deferred', source: 'docs' }])
})

it('does not rescale partial categories to a total or add resource tokens twice', () => {
  const usage = normalizeContextUsage({ ...native, totalTokens: 40000, rawMaxTokens: 1000000 }, 1000000)
  expect(usage.used?.tokens).toBe(40000)
  expect(usage.breakdown?.coverage).toBe('partial')
  expect(usage.breakdown?.categories[0].tokens).toBe(34087)
  expect(usage.free?.tokens).toBe(927000)
})

it('does not invent a zero reserve or sum possibly overlapping buffers', () => {
  for (const categories of [
    native.categories.slice(0, 2),
    [...native.categories, { name: 'Another buffer', tokens: 5000, kind: 'buffer' as const, color: '' }]
  ]) {
    const usage = normalizeContextUsage({ ...native, rawMaxTokens: 1000000, categories }, 1000000)
    expect(usage.reserved).toBeUndefined()
    expect(usage.free).toBeUndefined()
  }
})

it('falls back from unknown category IDs and versions allocation changes', () => {
  const usage = normalizeContextUsage(
    {
      ...native,
      categories: [
        {
          id: 'future_messages' as SDKControlGetContextUsageResponse['categories'][number]['id'],
          name: 'Messages',
          kind: 'used',
          tokens: 34087,
          color: ''
        }
      ]
    },
    1000000
  )
  expect(usage.breakdown?.categories[0].key).toBe('messages')
  const disabled = normalizeContextUsage({ ...native, isAutoCompactEnabled: false }, 1000000)
  expect(disabled.revision).not.toBe(normalizeContextUsage(native, 1000000).revision)
})

async function partial(test: Awaited<ReturnType<typeof wireFixture>>, event: SDKPartialAssistantMessage['event']) {
  const uuid = randomUUID()
  test.send({ type: 'stream_event', uuid, session_id: test.sessionId, parent_tool_use_id: null, event })
  await test.view.event((message) => 'uuid' in message && message.uuid === uuid)
}

async function start(test: Awaited<ReturnType<typeof wireFixture>>, model: string) {
  await partial(test, { type: 'message_start', message: { ...test.assistant('').message, model } })
}

it.each(['unmapped-model', 'gateway-model[1m]'])(
  'keeps the active response model through output deltas: %s',
  async (model) => {
    const test = await wireFixture({
      model: 'gateway-model',
      contextWindow: { model: 'gateway-model', tokens: 1000000 }
    })
    try {
      await start(test, 'gateway-model')
      expect(test.view.snapshot.contextUsage).toMatchObject({ status: 'confirmed', value: { model: 'gateway-model' } })
      await start(test, model)
      await partial(test, {
        type: 'message_delta',
        context_management: null,
        delta: { stop_reason: null, stop_sequence: null, container: null, stop_details: null },
        usage: {
          output_tokens: 2,
          output_tokens_details: null,
          fallback_credit: null,
          input_tokens: null,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          iterations: null,
          server_tool_use: null
        }
      })
      expect(test.view.snapshot.contextUsage).toMatchObject(
        model === 'unmapped-model'
          ? { status: 'confirmed', value: { model } }
          : { status: 'confirmed', value: { model, contextWindow: 1000000 } }
      )
      if (model === 'unmapped-model' && test.view.snapshot.contextUsage?.status === 'confirmed')
        expect(test.view.snapshot.contextUsage.value).not.toHaveProperty('contextWindow')
    } finally {
      await test.close()
    }
  }
)

it.each(['failure', 'unknown-window'])(
  'publishes failed and partial context reads to current and new observers: %s',
  async (mode) => {
    let reads = 0
    const test = await wireFixture({
      contextWindow: { model: native.model, tokens: 1000000 },
      async contextUsage() {
        if (reads++ === 0) return native
        if (mode === 'failure') throw new Error('context read failed')
        return { ...native, model: 'unmapped-model' }
      }
    })
    try {
      expect(await test.root.contextUsage()).toMatchObject({ status: 'confirmed' })
      await test.view.subscription.drain()
      expect(test.view.snapshot.contextUsage?.status).toBe('confirmed')
      const result = await test.root.contextUsage()
      if (mode === 'failure') {
        expect(result).toMatchObject({ status: 'unknown', error: { code: 'native-error' } })
      } else {
        expect(result).toMatchObject({
          status: 'confirmed',
          value: { model: 'unmapped-model', used: { tokens: native.totalTokens } }
        })
        if (result.status === 'confirmed') expect(result.value).not.toHaveProperty('contextWindow')
      }
      await test.view.subscription.drain()
      expect(test.view.snapshot.contextUsage).toEqual(result)
      const late = await observe(test.root)
      await late.subscription.drain()
      expect(late.snapshot.contextUsage).toEqual(result)
      await late.subscription.stop()
    } finally {
      await test.close()
    }
  }
)

it.each(['model', 'read'])(
  'fences a late failed context read after a newer %s establishes a reading',
  async (change) => {
    let reads = 0
    let fail!: (error: Error) => void
    const pending = new Promise<SDKControlGetContextUsageResponse>((_resolve, reject) => {
      fail = reject
    })
    const test = await wireFixture({
      contextWindow: { model: native.model, tokens: 1000000 },
      contextUsage: async () => (++reads === 2 ? pending : native)
    })
    try {
      expect(await test.root.contextUsage()).toMatchObject({ status: 'confirmed' })
      const reading = test.root.contextUsage()
      await expect.poll(() => reads).toBe(2)
      if (change === 'model') await start(test, 'gateway-model[1m]')
      else expect(await test.root.contextUsage()).toMatchObject({ status: 'confirmed' })
      const current = test.view.snapshot.contextUsage
      expect(current).toMatchObject({
        status: 'confirmed',
        value: { model: change === 'model' ? 'gateway-model[1m]' : 'gateway-model' }
      })
      fail(new Error('late failure'))
      expect(await reading).toMatchObject({ status: 'unknown', error: { code: 'context-changed' } })
      await test.view.subscription.drain()
      expect(test.view.snapshot.contextUsage).toEqual(current)
    } finally {
      fail(new Error('cleanup'))
      await test.close()
    }
  }
)
