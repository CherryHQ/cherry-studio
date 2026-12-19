import { describe, expect, it } from 'vitest'

import { bundledCatalog } from '../bundled-catalog'
import { inferReasoningControls } from '../patterns/reasoning-heuristics'
import { createRegistry } from '../registry'

const registry = createRegistry(bundledCatalog)

describe('LongCat catalog', () => {
  it.each([
    { apiModelId: 'LongCat-2.5', id: 'longcat-2-5', inputModalities: ['text', 'image', 'video'] },
    { apiModelId: 'LongCat-2.6-Flash-Preview', id: 'longcat-2-6-flash-preview', inputModalities: ['text', 'image'] }
  ])('catalogs $apiModelId with the supported inputs and documented limits', ({ apiModelId, id, inputModalities }) => {
    expect(registry.findModel(apiModelId)).toMatchObject({
      id,
      ownedBy: 'meituan',
      contextWindow: 1_048_576,
      maxOutputTokens: 262_144,
      inputModalities,
      outputModalities: ['text'],
      capabilities: expect.arrayContaining(['function-call', 'reasoning', 'image-recognition']),
      reasoning: { controls: [{ kind: 'toggle' }] }
    })
  })

  it('offers the stable model with its Responses reasoning controls', () => {
    expect(registry.findOverride('longcat', 'LongCat-2.5')).toMatchObject({
      apiModelId: 'LongCat-2.5',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages', 'openai-responses'],
      parameterSupport: { temperature: { supported: false } },
      reasoningContracts: {
        'openai-responses': {
          support: { controls: [{ kind: 'effort', values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] }] }
        }
      }
    })
  })

  it('offers only Chat Completions for the preview without advertising video', () => {
    const preview = registry.findModel('LongCat-2.6-Flash-Preview')
    expect(preview?.capabilities).not.toContain('video-recognition')
    expect(registry.findModel('LongCat-2.5')?.capabilities).toContain('video-recognition')
    const offer = registry.findOverride('longcat', 'LongCat-2.6-Flash-Preview')
    expect(offer).toMatchObject({
      apiModelId: 'LongCat-2.6-Flash-Preview',
      endpointTypes: ['openai-chat-completions'],
      parameterSupport: { temperature: { supported: false } }
    })
    expect(offer?.reasoningContracts).toBeUndefined()
  })

  it.each([
    'LongCat-2.5',
    'longcat-2-5',
    'meituan/LongCat-2.5',
    'LongCat-2.6-Flash-Preview',
    'longcat-2-6-flash-preview',
    'meituan/LongCat-2.6-Flash-Preview'
  ])('recognizes the thinking switch for custom-provider ID %s', (id) =>
    expect(inferReasoningControls(id)).toEqual([{ kind: 'toggle' }])
  )

  it('preserves LongCat 2.0 limits and endpoints', () => {
    expect(registry.findModel('LongCat-2.0')?.maxOutputTokens).toBe(131_072)
    expect(registry.findOverride('longcat', 'LongCat-2.0')?.endpointTypes).toEqual([
      'openai-chat-completions',
      'anthropic-messages'
    ])
  })
})
