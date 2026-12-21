import { randomBytes } from 'node:crypto'

import type { AssistantMessage, Message, Model as PiModel, ToolResultMessage } from '@earendil-works/pi-ai'
import {
  AgentDoc,
  createRegistry,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type HookApi
} from '@earendil-works/pi-durable'
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  clearOutboundMediaVariantCacheForTest,
  DEFAULT_UPSTREAM_BODY_LIMIT,
  outboundMediaBudgetFor,
  RADEON_CLOUD_BODY_LIMIT
} from '@main/ai/messages/outboundMediaBudget'

import {
  createDurableMediaExtension,
  createDurableMediaTasksExtension,
  IMAGE_OFFLOAD_TASK_NAME,
  planPiDurableImageOffloadEdits,
  projectPiDurableRequestMessages
} from './durableMediaExtension'
import { PI_TOOL_IMAGE_RESIZE } from './gatewayModelBinding'

const KiB = 1024
const MiB = 1024 * KiB
const asEntryId = (value: string) => value as unknown as EntryId
const convId = 'conv-1' as unknown as EntryRecord['conversationId']

function base64Payload(bytes: number, char = 'A'): string {
  return char.repeat(bytes)
}

async function noisyPngBase64(width: number, height: number): Promise<string> {
  const raw = Buffer.alloc(width * height * 3)
  let seed = 54321
  for (let pixel = 0; pixel < width * height; pixel++) {
    const x = pixel % width
    const y = Math.floor(pixel / width)
    const vals = [(x * 255) / width, (y * 255) / height, 128]
    for (let c = 0; c < 3; c++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      raw[pixel * 3 + c] = Math.max(0, Math.min(255, Math.round(vals[c]) + ((seed >> 16) % 24) - 12))
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer()
  return png.toString('base64')
}

async function densePngBase64(width: number, height: number, seedOffset = 0): Promise<string> {
  const raw = Buffer.alloc(width * height * 3)
  let seed = (0x12345678 + seedOffset * 2654435761) >>> 0
  for (let i = 0; i < raw.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    raw[i] = seed & 0xff
    if (i + 1 < raw.length) raw[i + 1] = (seed >>> 8) & 0xff
    if (i + 2 < raw.length) raw[i + 2] = (seed >>> 16) & 0xff
    if (i + 3 < raw.length) raw[i + 3] = (seed >>> 24) & 0xff
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 1 })
    .toBuffer()
  return png.toString('base64')
}

function makeToolCallAssistant(callId: string, filePath: string): AssistantMessage {
  return {
    role: 'assistant',
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: 'toolUse',
    timestamp: 1,
    content: [{ type: 'toolCall', id: callId, name: 'read', arguments: { path: filePath } }]
  }
}

function makeImageToolResult(callId: string, data: string): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: callId,
    toolName: 'read',
    isError: false,
    timestamp: 2,
    content: [
      { type: 'text', text: `Read image ${callId}` },
      { type: 'image', mimeType: 'image/png', data }
    ]
  }
}

afterEach(() => {
  clearOutboundMediaVariantCacheForTest()
})

describe('planPiDurableImageOffloadEdits', () => {
  const budget = outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT) // 12 -> 6 MiB (step 3 MiB), 20 -> 10 images

  it('returns empty when active entries stay within both byte and count budgets', () => {
    const entries: EntryRecord[] = [
      {
        id: asEntryId('0001'),
        conversationId: convId,
        kind: 'pi.assistant',
        model: [makeToolCallAssistant('c0', '/tmp/shot-0.png')]
      },
      {
        id: asEntryId('0002'),
        conversationId: convId,
        kind: 'pi.tool-result',
        model: [makeImageToolResult('c0', base64Payload(1 * MiB))]
      }
    ]
    expect(
      planPiDurableImageOffloadEdits(entries, { protectedEntryIds: new Set([asEntryId('0002')]), budget })
    ).toEqual([])
  })

  it('creates monotonic ContextEdit replacements with sourcePath while protecting current round and respecting head markers', () => {
    const entries: EntryRecord[] = [
      // Before head marker (must be ignored even though huge)
      {
        id: asEntryId('0000'),
        conversationId: convId,
        kind: 'pi.tool-result',
        model: [makeImageToolResult('old_pre_head', base64Payload(10 * MiB))]
      },
      {
        id: asEntryId('0001'),
        conversationId: convId,
        kind: 'compaction',
        head: asEntryId('0001'),
        model: [{ role: 'user', timestamp: 1, content: 'Compacted summary' }]
      }
    ]

    for (let i = 0; i < 6; i++) {
      const aId = asEntryId(String(10 + i * 2).padStart(4, '0'))
      const rId = asEntryId(String(11 + i * 2).padStart(4, '0'))
      entries.push(
        {
          id: aId,
          conversationId: convId,
          kind: 'pi.assistant',
          model: [makeToolCallAssistant(`call_${i}`, `/tmp/shot-${i}.png`)]
        },
        {
          id: rId,
          conversationId: convId,
          kind: 'pi.tool-result',
          model: [makeImageToolResult(`call_${i}`, base64Payload(3 * MiB, String(i)))]
        }
      )
    }

    // Current round = last assistant + last tool result (call_5 at entry 0021)
    const protectedEntryIds = new Set([asEntryId('0020'), asEntryId('0021')])
    // 6 active images * 3 MiB = 18 MiB (> 12 MiB high); omit ceil((18-6)/3)*3 = 12 MiB => first 4 entries
    const planned = planPiDurableImageOffloadEdits(entries, { protectedEntryIds, budget })
    expect(planned).toHaveLength(4)
    expect(planned.map((e) => e.target)).toEqual([
      asEntryId('0011'),
      asEntryId('0013'),
      asEntryId('0015'),
      asEntryId('0017')
    ])

    const firstEdit = planned[0]
    expect(firstEdit.action).toBe('replace')
    if (firstEdit.action === 'replace') {
      const resultMsg = firstEdit.messages[0] as ToolResultMessage
      expect(resultMsg.content[1]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('Original file preserved at "/tmp/shot-0.png"')
      })
    }

    // Committing the offload entry makes those 4 targets already replaced -> next check produces zero edits!
    const withCommittedOffload: EntryRecord[] = [
      ...entries,
      {
        id: asEntryId('0022'),
        conversationId: convId,
        kind: IMAGE_OFFLOAD_TASK_NAME,
        edits: planned
      }
    ]
    expect(planPiDurableImageOffloadEdits(withCommittedOffload, { protectedEntryIds, budget })).toEqual([])
  })

  it('respects image count limits even when individual images are tiny', () => {
    const mistralBudget = outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT, { id: 'mistral-large', name: 'Mistral' })
    const entries: EntryRecord[] = []
    for (let i = 0; i < 9; i++) {
      entries.push(
        {
          id: asEntryId(`a_${String(i).padStart(2, '0')}`),
          conversationId: convId,
          kind: 'pi.assistant',
          model: [makeToolCallAssistant(`c_${i}`, `/tmp/m-${i}.png`)]
        },
        {
          id: asEntryId(`r_${String(i).padStart(2, '0')}`),
          conversationId: convId,
          kind: 'pi.tool-result',
          model: [makeImageToolResult(`c_${i}`, base64Payload(4 * KiB, 'M'))]
        }
      )
    }
    const protectedIds = new Set([asEntryId('a_08'), asEntryId('r_08')])
    // Mistral 8 -> 4 step 2: at 9 images omit ceil((9-4)/2)*2 = 6 oldest images
    const edits = planPiDurableImageOffloadEdits(entries, { protectedEntryIds: protectedIds, budget: mistralBudget })
    expect(edits).toHaveLength(6)
    expect(edits.map((e) => e.target)).toEqual(['r_00', 'r_01', 'r_02', 'r_03', 'r_04', 'r_05'].map(asEntryId))
  })

  it('waits for a full prunable budget step on Radeon 5 MiB when the protected turn exceeds target (#28714)', () => {
    const radeonBudget = outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT) // high 3 MiB, target 1.5 MiB, step 768 KiB
    const makeEntries = (historicalCount: number): EntryRecord[] => {
      const entries: EntryRecord[] = []
      for (let i = 0; i < historicalCount; i++) {
        entries.push(
          {
            id: asEntryId(`ha_${i}`),
            conversationId: convId,
            kind: 'pi.assistant',
            model: [makeToolCallAssistant(`h_${i}`, `/tmp/h-${i}.png`)]
          },
          {
            id: asEntryId(`hr_${i}`),
            conversationId: convId,
            kind: 'pi.tool-result',
            model: [makeImageToolResult(`h_${i}`, base64Payload(432 * KiB, String(i)))]
          }
        )
      }
      entries.push(
        {
          id: asEntryId('cur_a'),
          conversationId: convId,
          kind: 'pi.assistant',
          model: [makeToolCallAssistant('cur', '/tmp/cur.png')]
        },
        {
          id: asEntryId('cur_r'),
          conversationId: convId,
          kind: 'pi.tool-result',
          model: [makeImageToolResult('cur', base64Payload(2700 * KiB, 'C'))]
        }
      )
      return entries
    }
    const protectedEntryIds = new Set([asEntryId('cur_a'), asEntryId('cur_r')])

    // 1 historical turn (432 KiB < 768 KiB step) with 2.64 MiB protected -> no churn.
    expect(planPiDurableImageOffloadEdits(makeEntries(1), { protectedEntryIds, budget: radeonBudget })).toEqual([])

    // 2 historical turns (864 KiB >= 768 KiB step) -> offloads deterministically without touching protected turn.
    const twoHist = planPiDurableImageOffloadEdits(makeEntries(2), { protectedEntryIds, budget: radeonBudget })
    expect(twoHist.map((e) => e.target)).toEqual([asEntryId('hr_0'), asEntryId('hr_1')])

    // 3 historical turns (1296 KiB still in 768 KiB step) -> cut point holds on the exact same 2 targets.
    const threeHist = planPiDurableImageOffloadEdits(makeEntries(3), { protectedEntryIds, budget: radeonBudget })
    expect(threeHist.map((e) => e.target)).toEqual([asEntryId('hr_0'), asEntryId('hr_1')])
  })
})

describe('projectPiDurableRequestMessages', () => {
  const visionPolicy = {
    bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
    budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT),
    supportsImage: true
  }

  it('compresses historical images to <= 1568px while preserving current-turn dimensions, and downgrades non-vision routes', async () => {
    const histB64 = await noisyPngBase64(2200, 1100)
    const currB64 = await noisyPngBase64(1100, 1100)

    const messages: Message[] = [
      makeToolCallAssistant('c0', '/tmp/hist.png'),
      makeImageToolResult('c0', histB64),
      makeToolCallAssistant('c1', '/tmp/curr.png'),
      makeImageToolResult('c1', currB64)
    ]

    const compressed = await projectPiDurableRequestMessages(messages, visionPolicy)
    const histOut = (compressed[1] as ToolResultMessage).content[1]
    const currOut = (compressed[3] as ToolResultMessage).content[1]

    expect(histOut.type).toBe('image')
    if (histOut.type === 'image') {
      const meta = await sharp(Buffer.from(histOut.data, 'base64')).metadata()
      expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1568, 784])
    }

    expect(currOut.type).toBe('image')
    if (currOut.type === 'image') {
      const meta = await sharp(Buffer.from(currOut.data, 'base64')).metadata()
      expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1100, 1100])
    }

    // Switched to non-vision model -> projects every image into deterministic downgrade placeholder without mutating input
    const downgraded = await projectPiDurableRequestMessages(messages, { ...visionPolicy, supportsImage: false })
    expect((downgraded[1] as ToolResultMessage).content[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('[media omitted because this model does not accept image input; "hist.png"')
    })
    expect((downgraded[3] as ToolResultMessage).content[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Original file preserved at "/tmp/curr.png".')
    })
  })

  it('compresses historical toolResult images after an initial user message in multi-step tool loops', async () => {
    const histB64 = await noisyPngBase64(2200, 1100)
    const currB64 = await noisyPngBase64(1100, 1100)

    const messages: Message[] = [
      { role: 'user', timestamp: 0, content: 'Inspect screenshots' },
      makeToolCallAssistant('c0', '/tmp/hist.png'),
      makeImageToolResult('c0', histB64),
      makeToolCallAssistant('c1', '/tmp/curr.png'),
      makeImageToolResult('c1', currB64)
    ]

    const compressed = await projectPiDurableRequestMessages(messages, visionPolicy)
    const histOut = (compressed[2] as ToolResultMessage).content[1]
    const currOut = (compressed[4] as ToolResultMessage).content[1]

    expect(histOut.type).toBe('image')
    if (histOut.type === 'image') {
      const meta = await sharp(Buffer.from(histOut.data, 'base64')).metadata()
      expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1568, 784])
    }

    expect(currOut.type).toBe('image')
    if (currOut.type === 'image') {
      const meta = await sharp(Buffer.from(currOut.data, 'base64')).metadata()
      expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1100, 1100])
    }
  })

  it('prunes earlier historical toolResult images over budget after an initial user message while keeping current-step toolResult intact', async () => {
    const messages: Message[] = [{ role: 'user', timestamp: 0, content: 'Inspect screenshots' }]
    for (let i = 0; i < 6; i++) {
      messages.push(
        makeToolCallAssistant(`call_${i}`, `/tmp/shot-${i}.png`),
        makeImageToolResult(`call_${i}`, base64Payload(3 * MiB, String(i)))
      )
    }

    // 6 * 3 MiB = 18 MiB (> 12 MiB highBytes); omit ceil((18 - 6) / 3) * 3 = 12 MiB => first 4 toolResult images
    const pruned = await projectPiDurableRequestMessages(messages, visionPolicy)
    for (const index of [2, 4, 6, 8]) {
      expect((pruned[index] as ToolResultMessage).content[1]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('[media omitted from this request to fit budget')
      })
    }
    expect((pruned[2] as ToolResultMessage).content[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Original file preserved at "/tmp/shot-0.png"')
    })
    expect((pruned[10] as ToolResultMessage).content[1].type).toBe('image')
    expect((pruned[12] as ToolResultMessage).content[1].type).toBe('image')
  })

  it('fits two dense 3300x2400 current-turn images within the 5 MiB Radeon body limit during request projection (#28715)', async () => {
    const denseA = await densePngBase64(3300, 2400, 11)
    const denseB = await densePngBase64(3300, 2400, 12)
    const messages: Message[] = [
      {
        role: 'user',
        timestamp: 1,
        content: [
          { type: 'text', text: 'Inspect both renders' },
          { type: 'image', mimeType: 'image/png', data: denseA },
          { type: 'image', mimeType: 'image/png', data: denseB }
        ]
      }
    ]
    const radeonPolicy = {
      bodyLimit: RADEON_CLOUD_BODY_LIMIT,
      budget: outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT),
      supportsImage: true
    }

    const projected = await projectPiDurableRequestMessages(messages, radeonPolicy)
    expect(Buffer.byteLength(JSON.stringify(projected), 'utf8')).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)
    const content = projected[0].content
    expect(Array.isArray(content)).toBe(true)
    if (Array.isArray(content)) {
      expect(content[1].type).toBe('image')
      expect(content[2].type).toBe('image')
    }
  })

  it('preserves pixel dimensions of automation observation screenshots during Radeon hard-cap fitting', async () => {
    const shotA = await densePngBase64(2600, 1600, 21)
    const shotB = await densePngBase64(2600, 1600, 22)
    const messages: Message[] = [
      {
        role: 'toolResult',
        toolCallId: 'auto-1',
        toolName: 'automation_repl',
        isError: false,
        timestamp: 1,
        content: [
          { type: 'text', text: 'OBSERVATION 1\n{"id":"1","width":2600,"height":1600,"sequence":1}' },
          { type: 'image', mimeType: 'image/png', data: shotA },
          { type: 'image', mimeType: 'image/png', data: shotB }
        ]
      }
    ]
    const radeonPolicy = {
      bodyLimit: RADEON_CLOUD_BODY_LIMIT,
      hardBodyLimit: RADEON_CLOUD_BODY_LIMIT,
      budget: outboundMediaBudgetFor(RADEON_CLOUD_BODY_LIMIT),
      supportsImage: true
    }

    const projected = await projectPiDurableRequestMessages(messages, radeonPolicy)
    expect(Buffer.byteLength(JSON.stringify(projected), 'utf8')).toBeLessThanOrEqual(RADEON_CLOUD_BODY_LIMIT)
    const content = projected[0].content
    expect(Array.isArray(content)).toBe(true)
    if (Array.isArray(content)) {
      // Never silently downscale automation screenshots: either keep exact 2600x1600 geometry or omit with a placeholder.
      for (const idx of [1, 2]) {
        const block = content[idx]
        if (block.type === 'image') {
          const meta = await sharp(Buffer.from(block.data, 'base64')).metadata()
          expect([meta.width, meta.height]).toEqual([2600, 1600])
        } else {
          expect(block).toMatchObject({ type: 'text', text: expect.stringContaining('exceeds provider payload limit') })
        }
      }
    }
  })
})

describe('DurableBackend multi-root task registration', () => {
  it('installs shared media tasks once and allows multiple namespaced media extensions', () => {
    const registry = createRegistry()
    registry.install(createDurableMediaTasksExtension())

    const extA = createDurableMediaExtension({
      getRoutePolicy: () => ({
        bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
        budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT),
        supportsImage: true
      })
    })
    const extB = createDurableMediaExtension({
      getRoutePolicy: () => ({
        bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
        budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT),
        supportsImage: false
      })
    })

    registry.install({ ...extA, name: 'root-a/cherry.media' })
    registry.install({ ...extB, name: 'root-b/cherry.media' })

    expect(registry.snapshot().task(IMAGE_OFFLOAD_TASK_NAME)).toBeDefined()
    expect(registry.snapshot().extension('root-a/cherry.media')).toBeDefined()
    expect(registry.snapshot().extension('root-b/cherry.media')).toBeDefined()
  })

  it('resolves per-conversation vision capabilities so vision subagents under non-vision parents keep images (Finding #7)', async () => {
    const ext = createDurableMediaExtension({
      getRoutePolicy: (resolved) => ({
        bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
        budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT),
        supportsImage: resolved?.piModel ? resolved.piModel.input.includes('image') : false
      })
    })
    const beforeRequest = (
      ext.hooks![0] as {
        handlers: {
          beforeRequest: (
            req: { messages: readonly Message[] },
            api: HookApi,
            ctx: unknown
          ) => Promise<{ messages?: readonly Message[] } | undefined>
        }
      }
    ).handlers.beforeRequest
    const visionChild = {
      id: 'openai:gpt-4o',
      name: 'GPT-4o',
      input: ['text', 'image']
    } as unknown as PiModel<'openai-completions'>
    const textChild = { id: 'openai:text', name: 'Text', input: ['text'] } as unknown as PiModel<'openai-completions'>

    const makeApi = (piModel: PiModel<'openai-completions'>, id: number) =>
      ({
        conversationId: id as ConversationId,
        snapshot: vi.fn(async (token) =>
          token === AgentDoc ? { model: { provider: 'openai', modelId: piModel.id } } : undefined
        ),
        models: { getModel: vi.fn(() => piModel) }
      }) as unknown as HookApi

    const messages: Message[] = [
      makeToolCallAssistant('c0', '/tmp/sub.png'),
      makeImageToolResult('c0', base64Payload(1024))
    ]
    const ctx = {} as Parameters<HookApi['entries']>[3]

    // Vision child keeps image despite non-vision default root policy
    expect(await beforeRequest({ messages }, makeApi(visionChild, 2), ctx)).toBeUndefined()
    // Non-vision child downgrades image
    const downgraded = await beforeRequest({ messages }, makeApi(textChild, 3), ctx)
    expect(downgraded?.messages?.[1]).toMatchObject({
      content: [expect.anything(), { type: 'text', text: expect.stringContaining('does not accept image input') }]
    })
  })

  it('expresses PI_TOOL_IMAGE_RESIZE.maxBytes in pi-durable base64Length units for 1 MiB raw images (Finding #8)', async () => {
    expect(PI_TOOL_IMAGE_RESIZE.maxBytes).toBe(Math.ceil((1024 * 1024) / 3) * 4)

    const processor = await createNodePhotonImages({ worker: false })
    // Build a valid ~880 KiB PNG (between 768 KiB false ceiling and 1 MiB raw) using incompressible RGB noise.
    const pngMid = await sharp(randomBytes(540 * 540 * 3), { raw: { width: 540, height: 540, channels: 3 } })
      .png()
      .toBuffer()
    expect(pngMid.byteLength).toBeGreaterThan(768 * 1024)
    expect(pngMid.byteLength).toBeLessThanOrEqual(1024 * 1024)

    const prepared = await processor.prepare(pngMid, 'image/png', PI_TOOL_IMAGE_RESIZE)
    expect(prepared).toBeDefined()
    expect(prepared?.mimeType).toBe('image/png')
    expect(prepared?.convertedFrom).toBeUndefined()
    expect(prepared?.resized).toBeUndefined()
  })

  it('skips entry scans under budget in afterTools and stops descending scans at latestHead when offloading (Finding #13)', async () => {
    const policy = {
      bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
      budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT),
      supportsImage: true
    }
    const ext = createDurableMediaExtension({ getRoutePolicy: () => policy })
    const handlers = (
      ext.hooks![0] as {
        handlers: {
          beforeRequest: (req: { messages: readonly Message[] }, api: HookApi, ctx: unknown) => Promise<unknown>
          afterTools: (assistant: EntryId, results: readonly EntryId[], api: HookApi, ctx: unknown) => Promise<unknown>
        }
      }
    ).handlers

    const entriesSpy = vi.fn()
    const entryMap = new Map<EntryId, EntryRecord>()
    const rSmall = asEntryId('0010')
    entryMap.set(rSmall, {
      id: rSmall,
      conversationId: convId,
      kind: 'pi.tool-result',
      model: [makeImageToolResult('c_small', base64Payload(100 * KiB))]
    })
    const api = {
      conversationId: convId,
      snapshot: vi.fn(async () => undefined),
      models: { getModel: vi.fn() },
      entry: vi.fn(async (id: EntryId) => entryMap.get(id)),
      entries: entriesSpy
    } as unknown as HookApi
    const ctx = {} as Parameters<HookApi['entries']>[3]

    // 1. Under budget: beforeRequest primes tracker -> afterTools does 0 api.entries scans
    await handlers.beforeRequest({ messages: [] }, api, ctx)
    expect(await handlers.afterTools(asEntryId('0009'), [rSmall], api, ctx)).toBeUndefined()
    expect(entriesSpy).not.toHaveBeenCalled()

    // 2. Over budget after compaction head: descending scan stops once head target is included
    const preCompaction = asEntryId('0001')
    const headEntry = asEntryId('0005')
    const oldShotA = asEntryId('0011')
    const oldShotB = asEntryId('0012')
    const curAssistant = asEntryId('0013')
    const curShot = asEntryId('0014')
    entryMap.set(curShot, {
      id: curShot,
      conversationId: convId,
      kind: 'pi.tool-result',
      model: [makeImageToolResult('c_cur', base64Payload(5 * MiB))]
    })

    // Seed observed near high watermark so adding 5 MiB crosses 12 MiB highBytes
    await handlers.beforeRequest(
      {
        messages: [
          makeImageToolResult('c_a', base64Payload(5 * MiB)),
          makeImageToolResult('c_b', base64Payload(5 * MiB))
        ]
      },
      api,
      ctx
    )

    entriesSpy.mockImplementation(async (query: { order?: string }, _limit: number, cursor?: string) => {
      expect(query.order).toBe('descending')
      if (!cursor) {
        return {
          items: [
            entryMap.get(curShot)!,
            {
              id: curAssistant,
              conversationId: convId,
              kind: 'pi.assistant',
              model: [makeToolCallAssistant('c_cur', '/tmp/cur.png')]
            },
            {
              id: oldShotB,
              conversationId: convId,
              kind: 'pi.tool-result',
              model: [makeImageToolResult('c_b', base64Payload(5 * MiB))]
            },
            {
              id: oldShotA,
              conversationId: convId,
              kind: 'pi.tool-result',
              model: [makeImageToolResult('c_a', base64Payload(5 * MiB))]
            },
            {
              id: headEntry,
              conversationId: convId,
              kind: 'compaction',
              head: headEntry,
              model: [{ role: 'user', timestamp: 1, content: 'Summary' }]
            }
          ],
          next: 'older-pre-compaction-page'
        }
      }
      return {
        items: [
          {
            id: preCompaction,
            conversationId: convId,
            kind: 'pi.tool-result',
            model: [makeImageToolResult('c_pre', base64Payload(20 * MiB))]
          }
        ],
        next: undefined
      }
    })

    const decision = (await handlers.afterTools(curAssistant, [curShot], api, ctx)) as { tasks?: unknown[] } | undefined
    expect(entriesSpy).toHaveBeenCalledTimes(1)
    expect(decision?.tasks).toHaveLength(1)
  })
})
