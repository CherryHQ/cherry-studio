import { fileURLToPath } from 'node:url'

import { assert, describe, expect, it } from 'vitest'

import type { ProtoProviderModelOverride } from '@cherrystudio/provider-registry'
import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { applyUserOverlay, type UserModelOverlay } from '@data/services/ModelService'
import {
  applyCapabilityOverride,
  createCustomModel,
  mergePresetModel,
  projectRuntimeReasoning,
  resolveReasoningProfileFromRegistry,
  synthesizePresetFromOverride
} from '@data/services/ProviderRegistryService'
import { encodeReasoningInvocation, resolveReasoningInvocation } from '@main/ai/utils/reasoningSerializers'
import { isNonChatModel } from '@shared/utils/model'

// Use string literals matching the actual enum values to avoid
// importing @cherrystudio/provider-registry just for the constants.
const CAPABILITY = {
  FUNCTION_CALL: 'function-call',
  IMAGE_RECOGNITION: 'image-recognition',
  REASONING: 'reasoning',
  EMBEDDING: 'embedding'
} as const

const registryDataUrl = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
const registryLoader = new RegistryLoader({
  models: fileURLToPath(new URL('models.json', registryDataUrl)),
  providers: fileURLToPath(new URL('providers.json', registryDataUrl)),
  providerModels: fileURLToPath(new URL('provider-models.json', registryDataUrl))
})

// ---------- applyCapabilityOverride ----------

describe('applyCapabilityOverride', () => {
  const base = [CAPABILITY.FUNCTION_CALL, CAPABILITY.IMAGE_RECOGNITION] as any[]

  it('returns a copy of base when override is null', () => {
    const result = applyCapabilityOverride(base, null)
    expect(result).toEqual(base)
    expect(result).not.toBe(base)
  })

  it('returns a copy of base when override is undefined', () => {
    expect(applyCapabilityOverride(base, undefined)).toEqual(base)
  })

  it('adds capabilities', () => {
    const result = applyCapabilityOverride(base, { add: [CAPABILITY.REASONING] as any[] })
    expect(result).toContain(CAPABILITY.REASONING)
    expect(result).toContain(CAPABILITY.FUNCTION_CALL)
  })

  it('removes capabilities', () => {
    const result = applyCapabilityOverride(base, { remove: [CAPABILITY.FUNCTION_CALL] as any[] })
    expect(result).not.toContain(CAPABILITY.FUNCTION_CALL)
    expect(result).toContain(CAPABILITY.IMAGE_RECOGNITION)
  })

  it('force replaces all capabilities', () => {
    const result = applyCapabilityOverride(base, { force: [CAPABILITY.EMBEDDING] as any[] })
    expect(result).toEqual([CAPABILITY.EMBEDDING])
  })

  it('force takes precedence over add/remove', () => {
    const result = applyCapabilityOverride(base, {
      force: [CAPABILITY.EMBEDDING] as any[],
      add: [CAPABILITY.REASONING] as any[],
      remove: [CAPABILITY.FUNCTION_CALL] as any[]
    })
    expect(result).toEqual([CAPABILITY.EMBEDDING])
  })

  it('deduplicates when adding existing capabilities', () => {
    const result = applyCapabilityOverride(base, { add: [CAPABILITY.FUNCTION_CALL] as any[] })
    const count = result.filter((c) => c === CAPABILITY.FUNCTION_CALL).length
    expect(count).toBe(1)
  })
})

// ---------- createCustomModel ----------

describe('createCustomModel', () => {
  it('creates a minimal model with modelId as name', () => {
    const model = createCustomModel('openai', 'my-custom-model')
    expect(model.name).toBe('my-custom-model')
    expect(model.id).toContain('my-custom-model')
    expect(model.providerId).toBe('openai')
  })
})

// ---------- mergePresetModel ----------

describe('mergePresetModel', () => {
  const presetModel = {
    id: 'gpt-4o',
    name: 'GPT-4o',
    capabilities: [CAPABILITY.IMAGE_RECOGNITION, CAPABILITY.FUNCTION_CALL],
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    contextWindow: 128_000,
    maxOutputTokens: 4096
  } as any

  it('resolves CherryIN Fable 5.2 with its limits and sends xhigh through Messages', () => {
    const apiModelId = 'anthropic/claude-fable-5.2'
    const override = registryLoader.findOverride('cherryin', apiModelId)
    assert(override)
    const preset = registryLoader.findModel(override.modelId)
    assert(preset)
    const { wire } = resolveReasoningProfileFromRegistry({
      endpointType: 'anthropic-messages',
      wireDialect: preset.reasoning?.wireDialect
    })
    const model = mergePresetModel(preset, override, 'cherryin', wire)

    expect(model).toMatchObject({
      apiModelId,
      endpointTypes: ['anthropic-messages', 'openai-chat-completions'],
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      parameterSupport: { temperature: { supported: false }, topP: { supported: false }, topK: { supported: false } },
      reasoning: {
        defaultEffort: 'high',
        selectableEfforts: ['low', 'medium', 'high', 'xhigh', 'max']
      }
    })
    expect(encodeReasoningInvocation(resolveReasoningInvocation({ model, selection: 'xhigh', profile: wire }))).toEqual(
      {
        thinking: { type: 'adaptive', display: 'summarized' },
        effort: 'xhigh'
      }
    )
  })

  it('merges from preset when no override', () => {
    const model = mergePresetModel(presetModel, null, 'openai')
    expect(model.name).toBe('GPT-4o')
    expect(model.contextWindow).toBe(128_000)
    expect(model.capabilities).toContain(CAPABILITY.IMAGE_RECOGNITION)
  })

  it('applies catalog override on top of preset', () => {
    const override = {
      providerId: 'openai',
      modelId: 'gpt-4o',
      name: 'Provider GPT-4o',
      capabilities: { add: [CAPABILITY.REASONING] }
    } as any
    const model = mergePresetModel(presetModel, override, 'openai')
    expect(model.name).toBe('Provider GPT-4o')
    expect(model.capabilities).toEqual([CAPABILITY.IMAGE_RECOGNITION, CAPABILITY.FUNCTION_CALL, CAPABILITY.REASONING])
  })

  it('catalogOverride disabled=true sets isEnabled=false', () => {
    const override = { providerId: 'openai', modelId: 'gpt-4o', disabled: true } as any
    const model = mergePresetModel(presetModel, override, 'openai')
    expect(model.isEnabled).toBe(false)
  })

  it('projects Fast support from the provider-model override', () => {
    const override = {
      providerId: 'openai-codex',
      modelId: 'gpt-4o',
      supportsFastMode: true
    } satisfies ProtoProviderModelOverride
    expect(mergePresetModel(presetModel, override, 'openai-codex').supportsFastMode).toBe(true)
    expect(mergePresetModel(presetModel, null, 'openai-codex').supportsFastMode).toBeUndefined()
  })

  it('keeps the CherryIN DeepSeek OCR route out of chat selection', () => {
    const override = registryLoader.findOverride('cherryin', 'deepseek/deepseek-ocr(free)')
    assert(override)

    const preset = registryLoader.findModel(override.modelId) ?? synthesizePresetFromOverride(override)
    const model = mergePresetModel(preset, override, 'cherryin')

    expect(model.apiModelId).toBe('deepseek/deepseek-ocr(free)')
    expect(model.supportsChat).toBe(false)
    expect(isNonChatModel(model)).toBe(true)
  })

  it('keeps a sibling CherryIN chat route selectable', () => {
    const override = registryLoader.findOverride('cherryin', 'deepseek/deepseek-v3.2(free)')
    assert(override)

    const preset = registryLoader.findModel(override.modelId) ?? synthesizePresetFromOverride(override)
    const model = mergePresetModel(preset, override, 'cherryin')

    expect(model.apiModelId).toBe('deepseek/deepseek-v3.2(free)')
    expect(model.supportsChat).not.toBe(false)
    expect(isNonChatModel(model)).toBe(false)
  })
})

describe('CherryIN Qwen media capability overrides', () => {
  const unsupportedAudioModels = [
    ['qwen/qwen3.5-122b-a10b', 'qwen3-5-122b-a10b', ['text', 'image', 'video']],
    ['qwen/qwen3.5-27b', 'qwen3-5-27b', ['text', 'image', 'video']],
    ['qwen/qwen3.5-35b-a3b', 'qwen3-5-35b-a3b', ['text', 'image', 'video']],
    ['qwen/qwen3.5-35b-a3b(free)', 'qwen3-5-35b-a3b', ['text', 'image']],
    ['qwen/qwen3.5-397b-a17b', 'qwen3-5-397b-a17b', ['text', 'image', 'video']],
    ['qwen/qwen3.5-4b(free)', 'qwen3-5-4b', ['text', 'image']],
    ['qwen/qwen3.5-9b(free)', 'qwen3-5-9b', ['text', 'image']]
  ] as const

  it.each(unsupportedAudioModels)(
    'resolves %s without unsupported media',
    (apiModelId, presetModelId, inputModalities) => {
      const override = registryLoader.findOverride('cherryin', apiModelId)
      expect(override).not.toBeNull()

      const presetModel = registryLoader.findModel(override!.modelId)
      expect(presetModel?.id).toBe(presetModelId)

      const model = mergePresetModel(presetModel!, override, 'cherryin')
      expect(model.apiModelId).toBe(apiModelId)
      expect(model.capabilities).not.toContain('audio-recognition')
      expect(model.inputModalities).toEqual(inputModalities)
      expect(model.inputModalities).not.toContain('audio')

      if (!inputModalities.some((modality) => modality === 'video')) {
        expect(model.capabilities).not.toContain('video-recognition')
      }
    }
  )

  it('preserves Qwen Omni audio support', () => {
    expect(registryLoader.findOverride('cherryin', 'qwen3-omni-flash')).toBeNull()

    const presetModel = registryLoader.findModel('qwen3-omni-flash')
    expect(presetModel?.capabilities).toContain('audio-recognition')
    expect(presetModel?.inputModalities).toContain('audio')
  })
})

// ---------- mergePresetModel + applyUserOverlay (replaces mergeModelWithUser) ----------

describe('mergePresetModel + applyUserOverlay', () => {
  const presetModel = {
    id: 'gpt-4o',
    name: 'GPT-4o',
    capabilities: [CAPABILITY.IMAGE_RECOGNITION, CAPABILITY.FUNCTION_CALL],
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    contextWindow: 128_000,
    maxOutputTokens: 4096
  } as any

  it('user values take highest priority', () => {
    const overlay: UserModelOverlay = { name: 'My GPT-4o', contextWindow: 64_000 }
    const baseline = mergePresetModel(presetModel, null, 'openai')
    const model = applyUserOverlay(baseline, overlay)
    expect(model.name).toBe('My GPT-4o')
    expect(model.contextWindow).toBe(64_000)
  })

  it('three-layer conflict: user > catalogOverride > preset', () => {
    const override = {
      providerId: 'openai',
      modelId: 'gpt-4o',
      capabilities: { add: [CAPABILITY.REASONING] },
      limits: { contextWindow: 200_000, maxOutputTokens: 16_384 }
    } as any
    const overlay: UserModelOverlay = {
      name: 'User Override',
      contextWindow: 50_000,
      capabilities: [CAPABILITY.EMBEDDING]
    }
    const baseline = mergePresetModel(presetModel, override, 'openai')
    const model = applyUserOverlay(baseline, overlay)

    expect(model.name).toBe('User Override')
    expect(model.contextWindow).toBe(50_000)
    expect(model.capabilities).toEqual([CAPABILITY.EMBEDDING])
    expect(model.maxOutputTokens).toBe(16_384)
  })

  it('preset fields carry through when user provides null', () => {
    const overlay: UserModelOverlay = {
      name: null,
      contextWindow: null,
      capabilities: null
    }
    const baseline = mergePresetModel(presetModel, null, 'openai')
    const model = applyUserOverlay(baseline, overlay)
    expect(model.name).toBe('GPT-4o')
    expect(model.contextWindow).toBe(128_000)
    expect(model.capabilities).toContain(CAPABILITY.IMAGE_RECOGNITION)
  })
})

// ---------- mergePresetModel: field completeness ----------

describe('mergePresetModel — field completeness', () => {
  const fullPreset = {
    id: 'gpt-4o',
    name: 'GPT-4o',
    description: 'A multimodal model',
    capabilities: ['image-recognition', 'function-call'],
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    maxInputTokens: 120_000,
    reasoning: {
      supportedEfforts: ['low', 'medium', 'high'],
      thinkingTokenLimits: { min: 1024, max: 16384 }
    },
    pricing: {
      input: { perMillionTokens: 2.5, currency: 'USD' },
      output: { perMillionTokens: 10, currency: 'USD' },
      cacheRead: { perMillionTokens: 1.25, currency: 'USD' },
      cacheWrite: { perMillionTokens: 5, currency: 'USD' }
    }
  } as any

  it('all preset fields carry through when no override', () => {
    const model = mergePresetModel(fullPreset, null, 'openai')

    expect(model.name).toBe('GPT-4o')
    expect(model.description).toBe('A multimodal model')
    expect(model.group).toBeUndefined()
    expect(model.capabilities).toEqual(['image-recognition', 'function-call'])
    expect(model.inputModalities).toEqual(['text', 'image'])
    expect(model.outputModalities).toEqual(['text'])
    expect(model.contextWindow).toBe(128_000)
    expect(model.maxOutputTokens).toBe(4096)
    expect(model.isEnabled).toBe(true)
    expect(model.supportsStreaming).toBe(true)

    expect(model.pricing).toBeDefined()
    expect(model.pricing!.input.perMillionTokens).toBe(2.5)
    expect(model.pricing!.output.perMillionTokens).toBe(10)
    expect(model.pricing!.cacheRead?.perMillionTokens).toBe(1.25)
    expect(model.pricing!.cacheWrite?.perMillionTokens).toBe(5)

    expect(model.reasoning).toBeDefined()
    expect(model.reasoning!.selectableEfforts).toEqual(['low', 'medium', 'high'])
    expect(model.reasoning!.thinkingTokenLimits).toEqual({ min: 1024, max: 16384 })
  })

  it('catalogOverride fields override preset', () => {
    const override = {
      providerId: 'openai',
      modelId: 'gpt-4o',
      capabilities: { add: ['reasoning'] },
      limits: { contextWindow: 200_000, maxOutputTokens: 16_384 },
      inputModalities: ['text', 'image', 'audio']
    } as any
    const model = mergePresetModel(fullPreset, override, 'openai')

    expect(model.contextWindow).toBe(200_000)
    expect(model.maxOutputTokens).toBe(16_384)
    expect(model.inputModalities).toEqual(['text', 'image', 'audio'])
    expect(model.capabilities).toContain('reasoning')
    expect(model.capabilities).toContain('image-recognition')
    expect(model.description).toBe('A multimodal model')
    expect(model.pricing!.input.perMillionTokens).toBe(2.5)
  })
})

// ---------- mergePresetModel + applyUserOverlay: field completeness ----------

describe('mergePresetModel + applyUserOverlay — field completeness', () => {
  const fullPreset = {
    id: 'gpt-4o',
    name: 'GPT-4o',
    description: 'A multimodal model',
    capabilities: ['image-recognition', 'function-call'],
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    maxInputTokens: 120_000
  } as any

  it('null user fields do not clobber preset values', () => {
    const overlay: UserModelOverlay = {
      name: null,
      description: null,
      group: null,
      capabilities: null,
      inputModalities: null,
      outputModalities: null,
      contextWindow: null,
      maxOutputTokens: null,
      supportsStreaming: null,
      reasoning: null
    }
    const baseline = mergePresetModel(fullPreset, null, 'openai')
    const model = applyUserOverlay(baseline, overlay)

    expect(model.name).toBe('GPT-4o')
    expect(model.description).toBe('A multimodal model')
    expect(model.capabilities).toEqual(['image-recognition', 'function-call'])
    expect(model.inputModalities).toEqual(['text', 'image'])
    expect(model.outputModalities).toEqual(['text'])
    expect(model.contextWindow).toBe(128_000)
    expect(model.maxOutputTokens).toBe(4096)
  })

  it('user fields override both preset and catalogOverride', () => {
    const override = {
      providerId: 'openai',
      modelId: 'gpt-4o',
      limits: { contextWindow: 200_000 }
    } as any
    const overlay: UserModelOverlay = {
      name: 'My Model',
      contextWindow: 50_000,
      capabilities: ['embedding'] as any
    }
    const baseline = mergePresetModel(fullPreset, override, 'openai')
    const model = applyUserOverlay(baseline, overlay)

    expect(model.name).toBe('My Model')
    expect(model.contextWindow).toBe(50_000)
    expect(model.capabilities).toEqual(['embedding'])
    expect(model.description).toBe('A multimodal model')
    expect(model.inputModalities).toEqual(['text', 'image'])
  })
})

// ---------- mergePresetModel: pricing ----------

describe('mergePresetModel — pricing', () => {
  it('full pricing structure passes through intact', () => {
    const preset = {
      id: 'claude-4',
      name: 'Claude 4',
      pricing: {
        input: { perMillionTokens: 3, currency: 'USD' },
        output: { perMillionTokens: 15, currency: 'USD' },
        cacheRead: { perMillionTokens: 0.3, currency: 'USD' },
        cacheWrite: { perMillionTokens: 3.75, currency: 'USD' }
      }
    } as any
    const model = mergePresetModel(preset, null, 'anthropic')

    expect(model.pricing).toBeDefined()
    expect(model.pricing!.input).toEqual({ perMillionTokens: 3, currency: 'USD' })
    expect(model.pricing!.output).toEqual({ perMillionTokens: 15, currency: 'USD' })
    expect(model.pricing!.cacheRead).toEqual({ perMillionTokens: 0.3, currency: 'USD' })
    expect(model.pricing!.cacheWrite).toEqual({ perMillionTokens: 3.75, currency: 'USD' })
  })

  it('pricing is undefined when preset has no pricing', () => {
    const preset = { id: 'test', name: 'Test' } as any
    const model = mergePresetModel(preset, null, 'test')
    expect(model.pricing).toBeUndefined()
  })
})

// ---------- mergePresetModel: reasoning ----------

describe('mergePresetModel — reasoning', () => {
  it('reasoning from preset flows through', () => {
    const preset = {
      id: 'o1',
      name: 'o1',
      capabilities: ['reasoning'],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
        thinkingTokenLimits: { min: 1024, max: 32768 }
      }
    } as any
    const model = mergePresetModel(preset, null, 'openai')

    expect(model.reasoning).toBeDefined()
    expect(model.reasoning).not.toHaveProperty('type')
    expect(model.reasoning!.selectableEfforts).toEqual(['low', 'medium', 'high'])
    expect(model.reasoning!.thinkingTokenLimits).toEqual({ min: 1024, max: 32768 })
  })

  it('projects renderer choices through the resolved wire profile', () => {
    const preset = {
      id: 'o1',
      name: 'o1',
      capabilities: ['reasoning'],
      reasoning: { controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }] }
    } as any
    const model = mergePresetModel(preset, null, 'openai', { disabled: true })

    expect(model.reasoning).toBeDefined()
    expect(model.reasoning!.selectableEfforts).toEqual([])
  })

  it('replaces intrinsic controls with endpoint-specific support', () => {
    const preset = {
      id: 'hybrid-model',
      name: 'Hybrid Model',
      capabilities: ['reasoning'],
      reasoning: { controls: [{ kind: 'toggle' }] }
    } as any
    const support = {
      controls: [{ kind: 'effort' as const, values: ['high' as const, 'max' as const] }]
    }

    const model = mergePresetModel(preset, null, 'provider', undefined, support)

    expect(model.reasoning?.controls).toEqual(support.controls)
    expect(model.reasoning?.selectableEfforts).toEqual(['high', 'max'])
  })

  it('adds none when an endpoint exposes both effort and toggle controls', () => {
    const preset = {
      id: 'hybrid-effort-model',
      name: 'Hybrid Effort Model',
      capabilities: ['reasoning'],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }, { kind: 'toggle' }]
      }
    } as any
    const wire = {
      off: {
        operations: [{ target: 'reasoning.enabled' as const, value: { source: 'literal' as const, value: false } }]
      },
      effort: { operations: [{ target: 'reasoning.effort' as const, value: { source: 'effort' as const } }] }
    }

    const model = mergePresetModel(preset, null, 'provider', wire)

    expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high', 'none'])
  })

  it('prefers an endpoint-keyed model contract over the endpoint wire', () => {
    const endpointWire = {
      effort: { operations: [{ target: 'reasoningEffort' as const, value: { source: 'effort' as const } }] }
    }
    const contractWire = {
      effort: { operations: [{ target: 'reasoning_effort' as const, value: { source: 'effort' as const } }] }
    }

    const resolved = resolveReasoningProfileFromRegistry({
      endpointType: 'openai-chat-completions',
      format: { type: 'openai-chat', wire: endpointWire },
      contract: { wire: contractWire }
    })

    expect(resolved.wire).toBe(contractWire)
  })

  it('derives thinkingTokenLimits from contract budget controls when preset has no reasoning', () => {
    const preset = {
      id: 'qwen3-vl-235b-a22b',
      name: 'Qwen3 VL 235B A22B Instruct',
      capabilities: ['function-call', 'image-recognition']
    } as any
    const support = {
      controls: [{ kind: 'budget' as const, min: 1024, max: 38_912 }]
    }

    const model = mergePresetModel(preset, null, 'silicon', undefined, support)

    expect(model.reasoning?.controls).toEqual(support.controls)
    expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high'])
    expect(model.reasoning?.thinkingTokenLimits).toEqual({ min: 1024, max: 38_912 })
  })

  it('derives thinkingTokenLimits and defaultEffort in projectRuntimeReasoning when omitted from controls-only support', () => {
    const budgetOnly = projectRuntimeReasoning({ controls: [{ kind: 'budget', min: 1024, max: 38_912 }] }, {})
    expect(budgetOnly.thinkingTokenLimits).toEqual({ min: 1024, max: 38_912 })

    const effortWithDefault = projectRuntimeReasoning(
      { controls: [{ kind: 'effort', values: ['low', 'high'], default: 'high' }] },
      { effort: { operations: [{ target: 'reasoning_effort', value: { source: 'effort' } }] } }
    )
    expect(effortWithDefault.defaultEffort).toBe('high')

    const explicitLimits = projectRuntimeReasoning(
      {
        controls: [{ kind: 'budget', min: 1024, max: 38_912 }],
        thinkingTokenLimits: { min: 2048, max: 16_384 }
      },
      {}
    )
    expect(explicitLimits.thinkingTokenLimits).toEqual({ min: 2048, max: 16_384 })
  })
})

// ---------- mergePresetModel: edge cases ----------

describe('mergePresetModel — edge cases', () => {
  it('empty capabilities [] from preset → empty array in output', () => {
    const preset = { id: 'test', name: 'Test', capabilities: [] } as any
    const model = mergePresetModel(preset, null, 'test')
    expect(model.capabilities).toEqual([])
  })

  it('empty inputModalities [] from preset → undefined in output', () => {
    const preset = { id: 'test', name: 'Test', inputModalities: [] } as any
    const model = mergePresetModel(preset, null, 'test')
    expect(model.inputModalities).toBeUndefined()
  })

  it('replaceWith from catalogOverride becomes a UniqueModelId', () => {
    const preset = { id: 'gpt-4', name: 'GPT-4' } as any
    const override = { providerId: 'openai', modelId: 'gpt-4', replaceWith: 'gpt-4o' } as any
    const model = mergePresetModel(preset, override, 'openai')
    expect(model.replaceWith).toContain('gpt-4o')
  })
})

it.each([
  ['openrouter', true],
  ['gateway', false]
] as const)('keeps Astra media within the published %s route capabilities', (providerId, audio) => {
  const preset = registryLoader.findModel('gpt-6-3-astra')!
  const override = registryLoader.findOverride(providerId, 'openai/gpt-6.3-astra')!
  expect(override).toBeTruthy()
  const merged = mergePresetModel(preset, override, providerId)
  expect(merged.capabilities).not.toContain('video-recognition')
  expect(merged.inputModalities).not.toContain('video')
  expect(merged.capabilities?.includes('audio-recognition')).toBe(audio)
  expect(merged.inputModalities?.includes('audio')).toBe(audio)
})
