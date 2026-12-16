import type { AssistantMessage, Message, ToolResultMessage } from '@earendil-works/pi-ai'
import { createRegistry, type EntryId, type EntryRecord } from '@earendil-works/pi-durable'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'

import {
  clearOutboundMediaVariantCacheForTest,
  DEFAULT_UPSTREAM_BODY_LIMIT,
  outboundMediaBudgetFor
} from '@main/ai/messages/outboundMediaBudget'

import {
  createDurableMediaExtension,
  createDurableMediaTasksExtension,
  IMAGE_OFFLOAD_TASK_NAME,
  planPiDurableImageOffloadEdits,
  projectPiDurableRequestMessages
} from './durableMediaExtension'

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
})
