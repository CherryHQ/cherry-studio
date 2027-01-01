import type { LanguageModelV3, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { generateText, type ModelMessage } from 'ai'
import { describe, expect, it } from 'vitest'

import { routeToolResultMedia } from '@main/ai/messages/messageCapabilities'

import { planContextShift, resolveContextShiftBudget } from '../contextShift'

const VISION_CAPS = { image: true, video: false, audio: false }
const NO_TOOL_MEDIA_CAPS = { image: false, video: false, audio: false }

async function toLanguageModelPrompt(messages: ModelMessage[]): Promise<LanguageModelV3Prompt> {
  let captured: LanguageModelV3Prompt | undefined
  const model = {
    specificationVersion: 'v3',
    provider: 'test',
    modelId: 'vision-test',
    supportedUrls: {},
    doGenerate: async (options: { prompt: LanguageModelV3Prompt }) => {
      captured = options.prompt
      return {
        content: [{ type: 'text' as const, text: 'ok' }],
        finishReason: { unified: 'stop' as const, raw: 'stop' },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: []
      }
    },
    doStream: async () => {
      throw new Error('unused')
    }
  } as unknown as LanguageModelV3

  await generateText({ model, messages, maxRetries: 0 })
  if (!captured) throw new Error('expected generateText to capture prompt')
  return captured.map((message) => {
    if (message.role !== 'user') return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'file') return part
        const data = part.data instanceof Uint8Array ? Buffer.from(part.data).toString('base64') : part.data.toString()
        return { ...part, data }
      })
    }
  })
}

describe('planContextShift', () => {
  it('returns no droppable rounds for single-turn prompts with or without system messages', () => {
    const userOnly: LanguageModelV3Prompt = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
    expect(planContextShift(userOnly).droppableRounds).toEqual([])
    expect(planContextShift(userOnly).dropOldestRounds(1)).toBe(userOnly)

    const withSystem: LanguageModelV3Prompt = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read', input: {} }]
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'read', output: { type: 'text', value: 'ok' } }]
      }
    ]
    const plan = planContextShift(withSystem)
    expect(plan.droppableRounds).toEqual([])
    expect(plan.dropOldestRounds(3)).toBe(withSystem)

    const systemOnly: LanguageModelV3Prompt = [{ role: 'system', content: 'You are helpful.' }]
    expect(planContextShift(systemOnly).droppableRounds).toEqual([])
  })

  it('drops oldest complete rounds while preserving all system messages and the latest user tail', () => {
    const prompt: LanguageModelV3Prompt = [
      { role: 'system', content: 'System 1' },
      { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
      { role: 'system', content: 'System 2' },
      { role: 'user', content: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Reply 2' }] },
      { role: 'user', content: [{ type: 'text', text: 'Turn 3' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'tool-call', toolCallId: 'active-1', toolName: 'lookup', input: {} }
        ]
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'active-1', toolName: 'lookup', output: { type: 'text', value: '42' } }
        ]
      }
    ]

    const plan = planContextShift(prompt)
    expect(plan.droppableRounds).toEqual([
      [1, 2],
      [4, 5]
    ])

    expect(plan.dropOldestRounds(0)).toBe(prompt)
    expect(plan.dropOldestRounds(1)).toEqual([
      prompt[0],
      prompt[3],
      prompt[4],
      prompt[5],
      prompt[6],
      prompt[7],
      prompt[8]
    ])
    expect(plan.dropOldestRounds(99)).toEqual([prompt[0], prompt[3], prompt[6], prompt[7], prompt[8]])
  })

  it('keeps tool-call and tool-result pairs intact within each round and starts history with user after trimming', () => {
    const prompt: LanguageModelV3Prompt = [
      { role: 'system', content: 'System' },
      { role: 'assistant', content: [{ type: 'text', text: 'Leading orphan greeting' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'lead-call', toolName: 'ping', input: {} }]
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'lead-call', toolName: 'ping', output: { type: 'text', value: 'pong' } }
        ]
      },
      { role: 'user', content: [{ type: 'text', text: 'Q1' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '<|tool_call_start|>[search(q="a")]<|tool_call_end|>' },
          { type: 'tool-call', toolCallId: 'q1-call', toolName: 'search', input: { q: 'a' } }
        ]
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'q1-call', toolName: 'search', output: { type: 'text', value: 'res-a' } }
        ]
      },
      { role: 'user', content: [{ type: 'text', text: 'Q2' }] }
    ]

    const plan = planContextShift(prompt)
    expect(plan.droppableRounds).toEqual([
      [1, 2, 3],
      [4, 5, 6]
    ])

    const afterOne = plan.dropOldestRounds(1)
    expect(afterOne.filter((m) => m.role !== 'system')[0]?.role).toBe('user')
    expect(afterOne).toEqual([prompt[0], prompt[4], prompt[5], prompt[6], prompt[7]])

    const afterTwo = plan.dropOldestRounds(2)
    expect(afterTwo).toEqual([prompt[0], prompt[7]])
  })

  it('merges earlier rounds when a later prefix tool-result references an earlier tool-call', () => {
    const prompt: LanguageModelV3Prompt = [
      { role: 'user', content: [{ type: 'text', text: 'U1' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'cross-prefix', toolName: 'fetch', input: {} }]
      },
      { role: 'user', content: [{ type: 'text', text: 'U2' }] },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'cross-prefix',
            toolName: 'fetch',
            output: { type: 'text', value: 'data' }
          }
        ]
      },
      { role: 'user', content: [{ type: 'text', text: 'U3' }] }
    ]

    const plan = planContextShift(prompt)
    expect(plan.droppableRounds).toEqual([[0, 1, 2, 3]])
    expect(plan.dropOldestRounds(1)).toEqual([prompt[4]])
  })

  it('pins any round whose tool-call is referenced by the tail tool-result', () => {
    const prompt: LanguageModelV3Prompt = [
      { role: 'system', content: 'Sys' },
      { role: 'user', content: [{ type: 'text', text: 'Old 1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Ans 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'Old 2' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'tail-ref', toolName: 'read', input: {} }]
      },
      { role: 'user', content: [{ type: 'text', text: 'Intermediate' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Intermediate reply' }] },
      { role: 'user', content: [{ type: 'text', text: 'Latest' }] },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'tail-ref', toolName: 'read', output: { type: 'text', value: 'val' } }
        ]
      }
    ]

    const plan = planContextShift(prompt)
    expect(plan.droppableRounds).toEqual([[1, 2]])
    expect(plan.dropOldestRounds(1)).toEqual([
      prompt[0],
      prompt[3],
      prompt[4],
      prompt[5],
      prompt[6],
      prompt[7],
      prompt[8]
    ])
  })

  it('keeps single active turn intact when routeToolResultMedia appends a synthetic user image message', async () => {
    const routed = routeToolResultMedia(
      [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Read the report and return its first two numbers.' },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read_report', input: {} }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'read_report',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Report values: 0, 1' },
                  { type: 'image-data', data: 'AQID', mediaType: 'image/png' }
                ]
              }
            }
          ]
        }
      ],
      VISION_CAPS,
      NO_TOOL_MEDIA_CAPS
    )

    const prompt = await toLanguageModelPrompt(routed)
    expect(prompt.at(-1)).toMatchObject({
      role: 'user',
      providerOptions: { cherry: { toolResultMedia: true } }
    })

    const plan = planContextShift(prompt)
    expect(plan.droppableRounds).toEqual([])
    expect(plan.dropOldestRounds(1)).toBe(prompt)
  })

  it('groups older routeToolResultMedia images with their originating round without splitting', async () => {
    const routed = routeToolResultMedia(
      [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Inspect the first chart.' },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'old-1', toolName: 'read_chart', input: { id: 1 } }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'old-1',
              toolName: 'read_chart',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Chart 1 summary' },
                  { type: 'image-data', data: 'AQID', mediaType: 'image/png' }
                ]
              }
            }
          ]
        },
        { role: 'assistant', content: 'Chart 1 shows 10.' },
        { role: 'user', content: 'Inspect the second chart.' },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'new-1', toolName: 'read_chart', input: { id: 2 } }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'new-1',
              toolName: 'read_chart',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Chart 2 summary' },
                  { type: 'image-data', data: 'BAUG', mediaType: 'image/png' }
                ]
              }
            }
          ]
        }
      ],
      VISION_CAPS,
      NO_TOOL_MEDIA_CAPS
    )

    const prompt = await toLanguageModelPrompt(routed)
    expect(prompt).toHaveLength(10)

    const plan = planContextShift(prompt)
    expect(plan.droppableRounds).toEqual([[1, 2, 3, 4, 5]])

    const trimmed = plan.dropOldestRounds(1)
    expect(trimmed).toEqual([prompt[0], prompt[6], prompt[7], prompt[8], prompt[9]])
    expect(JSON.stringify(trimmed)).not.toContain('old-1')
    expect(JSON.stringify(trimmed)).not.toContain('Chart 1')
  })

  it('returns no droppable rounds when the only user message is a synthetic toolResultMedia attachment', () => {
    const prompt: LanguageModelV3Prompt = [
      { role: 'system', content: 'You are helpful.' },
      {
        role: 'user',
        providerOptions: { cherry: { toolResultMedia: true } },
        content: [
          { type: 'text', text: '[tool-result attachment call_id="c1" image=1]' },
          { type: 'file', data: 'AQID', mediaType: 'image/png' }
        ]
      }
    ]

    const plan = planContextShift(prompt)
    expect(plan.droppableRounds).toEqual([])
    expect(plan.dropOldestRounds(1)).toBe(prompt)
  })
})

describe('resolveContextShiftBudget', () => {
  it('computes hardLimit and shiftTarget with default and explicit reserves', () => {
    expect(resolveContextShiftBudget(8192)).toEqual({ hardLimit: 8191, shiftTarget: 7680 })
    expect(resolveContextShiftBudget(8192, 0)).toEqual({ hardLimit: 8191, shiftTarget: 7680 })
    expect(resolveContextShiftBudget(8192, 256)).toEqual({ hardLimit: 8191, shiftTarget: 7936 })
    expect(resolveContextShiftBudget(8192, 4096)).toEqual({ hardLimit: 8191, shiftTarget: 6144 })
    expect(resolveContextShiftBudget(1000)).toEqual({ hardLimit: 999, shiftTarget: 800 })
    expect(resolveContextShiftBudget(2)).toEqual({ hardLimit: 1, shiftTarget: 1 })
  })

  it('returns undefined for invalid or non-shiftable context sizes', () => {
    expect(resolveContextShiftBudget(0)).toBeUndefined()
    expect(resolveContextShiftBudget(1)).toBeUndefined()
    expect(resolveContextShiftBudget(-10)).toBeUndefined()
    expect(resolveContextShiftBudget(Number.NaN)).toBeUndefined()
    expect(resolveContextShiftBudget(8192.5)).toBeUndefined()
  })
})
