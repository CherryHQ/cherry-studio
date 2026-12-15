import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { inferReasoningControls } from '../patterns/reasoning-heuristics'
import { RegistryLoader } from '../registry-loader'

const dataDir = join(fileURLToPath(import.meta.url), '..', '..', '..', 'data')
const loader = new RegistryLoader({
  models: join(dataDir, 'models.json'),
  providers: join(dataDir, 'providers.json'),
  providerModels: join(dataDir, 'provider-models.json')
})
const efforts = ['low', 'medium', 'high', 'xhigh', 'max']

describe('MiniMax M4 catalog', () => {
  it('exposes the model limits, supported inputs and reasoning controls', () => {
    expect(loader.findModel('MiniMax-M4')).toMatchObject({
      name: 'MiniMax-M4',
      contextWindow: 1_000_000,
      maxOutputTokens: 262_144,
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      capabilities: expect.arrayContaining(['reasoning', 'function-call', 'image-recognition', 'video-recognition']),
      reasoning: { controls: [{ kind: 'effort', values: efforts, default: 'max' }] }
    })
    expect(loader.findModel('MiniMax-M4')?.parameterSupport).toBeUndefined()
  })

  it.each(['MiniMax-M4', 'minimax-m4', 'MiniMaxAI/MiniMax-M4'])(
    'infers five tiers for custom-provider ID %s without adding an off switch',
    (id) => expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: efforts }])
  )

  it.each([
    ['minimax', 'CNY', 5, 20, 0.3],
    ['minimax-global', 'USD', 0.8, 3.1, 0.05]
  ])('uses the exact model ID and regional pricing on %s', (providerId, currency, input, output, cacheRead) => {
    expect(loader.findOverride(providerId, 'minimax-m4')).toMatchObject({
      apiModelId: 'MiniMax-M4',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      parameterSupport: { temperature: { supported: false }, topP: { supported: false }, stopSequences: false },
      pricing: {
        input: { currency, perMillionTokens: input },
        output: { currency, perMillionTokens: output },
        cacheRead: { currency, perMillionTokens: cacheRead }
      }
    })
  })
})

describe('MiniMax M3.1 Flash catalog', () => {
  it('exposes the official multimodal model and always-on five-tier reasoning', () => {
    expect(loader.findModel('MiniMax-M3.1-Flash')).toMatchObject({
      name: 'MiniMax-M3.1-Flash',
      contextWindow: 1_000_000,
      inputModalities: ['text', 'image', 'video'],
      capabilities: expect.arrayContaining(['reasoning', 'function-call', 'image-recognition', 'video-recognition']),
      reasoning: {
        controls: [{ kind: 'effort', values: efforts, default: 'max' }],
        supportedEfforts: efforts,
        defaultEffort: 'max'
      }
    })
  })

  it.each(['MiniMax-M3.1-Flash', 'MiniMax-M3'])('omits fixed sampling parameters for %s', (id) => {
    expect(loader.findModel(id)?.parameterSupport).toMatchObject({
      temperature: { supported: false },
      topP: { supported: false },
      frequencyPenalty: false,
      presencePenalty: false
    })
  })

  it.each(['MiniMax-M3.1-Flash', 'minimax-m3-1-flash', 'MiniMaxAI/MiniMax-M3.1-Flash'])(
    'infers five tiers for custom-provider ID %s without adding an off switch',
    (id) => expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: efforts }])
  )

  it.each(['minimax', 'minimax-global'])('uses the exact API ID and both supported endpoints on %s', (providerId) => {
    expect(loader.findOverride(providerId, 'minimax-m3-1-flash')).toMatchObject({
      apiModelId: 'MiniMax-M3.1-Flash',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages']
    })
  })

  it('does not apply the new effort ladder to older or unannounced MiniMax models', () => {
    expect(loader.findModel('minimax-m3')?.reasoning?.controls).toEqual([{ kind: 'toggle' }])
    for (const id of ['MiniMax-M2.7', 'MiniMax-M3', 'MiniMax-M3.2-Flash']) {
      expect(inferReasoningControls(id)).toBeUndefined()
    }
  })

  it('pins the OpenCode Flash offer to Chat Completions with five-tier reasoning', () => {
    expect(loader.findOverride('opencode', 'minimax-m3.1-flash-free')).toMatchObject({
      apiModelId: 'minimax-m3.1-flash-free',
      endpointTypes: ['openai-chat-completions'],
      reasoningContracts: {
        'openai-chat-completions': {
          support: { controls: [{ kind: 'effort', values: efforts, default: 'max' }] }
        }
      }
    })
  })

  it.each(['minimax', 'minimax-global'])('offers MiniMax-H3-Image on OpenAI image endpoints for %s', (providerId) => {
    expect(loader.findOverride(providerId, 'minimax-h3-image')).toMatchObject({
      apiModelId: 'MiniMax-H3-Image',
      endpointTypes: ['openai-image-generation', 'openai-image-edit']
    })
    expect(loader.findModel('MiniMax-H3-Image')).toMatchObject({
      name: 'MiniMax-H3-Image',
      capabilities: expect.arrayContaining(['image-generation']),
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: { supports: { size: { default: '4096x4096' } } },
          edit: { supports: { size: { default: '4096x4096' } } }
        }
      }
    })
  })
})

describe('MiniMax DeepSeek-Flash catalog', () => {
  it('exposes DeepSeek-Flash with turn-offable thinking', () => {
    // id must stay minimax-deepseek-flash: normalizeModelId('DeepSeek-Flash') collides with DeepSeek's deepseek-flash
    expect(loader.findModel('minimax-deepseek-flash')).toMatchObject({
      name: 'DeepSeek-Flash',
      contextWindow: 1_000_000,
      maxOutputTokens: 393_216,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', ...efforts], default: 'max' }],
        supportedEfforts: ['none', ...efforts],
        defaultEffort: 'max'
      }
    })
  })

  it.each(['minimax', 'minimax-global'])('maps DeepSeek-Flash and its reasoning modes on %s', (providerId) => {
    const offer = loader.findOverride(providerId, 'minimax-deepseek-flash')
    expect(offer).toMatchObject({
      apiModelId: 'DeepSeek-Flash',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages']
    })
    expect(offer?.reasoningContracts?.['openai-chat-completions']?.wire).toEqual({
      off: { operations: [{ target: 'reasoningEffort', value: { source: 'literal', value: 'none' } }] },
      effort: { operations: [{ target: 'reasoningEffort', value: { source: 'effort' } }] }
    })
    expect(offer?.reasoningContracts?.['anthropic-messages']?.wire).toEqual({
      off: { operations: [{ target: 'thinking.type', value: { source: 'literal', value: 'disabled' } }] },
      effort: { operations: [{ target: 'effort', value: { source: 'effort' } }] }
    })
  })
})
