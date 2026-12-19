import { describe, expect, it } from 'vitest'

import type { SamplingSettings } from '@main/ai/types'
import type { AssistantSettings } from '@shared/data/types/assistant'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeAssistant as makeAssistantBase, makeModel } from '../../__tests__/fixtures'
import {
  adjustMaxOutputTokensForReasoning,
  filterStandardParams,
  getTemperature,
  getTopP,
  stripUnsupportedModelParams
} from '../modelParameters'

const OMIT_REASONING = { kind: 'omit' } as const
const OFF_REASONING = { kind: 'off' } as const
const AUTO_REASONING = { kind: 'auto' } as const
const EFFORT_REASONING = { kind: 'effort' } as const
const NO_BUDGET = { budgetTokens: undefined }

// modelParameters tests treat `enableTemperature: true` as the baseline,
// unlike DEFAULT_ASSISTANT_SETTINGS which has it false. Local wrapper keeps
// per-test settings calls terse.
function makeSampling(settings: Partial<AssistantSettings> = {}): SamplingSettings {
  return makeAssistantBase({ settings: { enableTemperature: true, ...settings } }).settings
}

describe('stripUnsupportedModelParams', () => {
  it('removes fixed-sampling Claude overrides from every request container without mutating inputs', () => {
    const parameters = Object.freeze({
      temperature: 0.5,
      topP: 0.8,
      top_p: 0.8,
      topK: 5,
      top_k: 5,
      maxOutputTokens: 1024,
      cachedContent: 'kept',
      cached_content: 'kept',
      metadata: Object.freeze({ top_k: 'application data' })
    })
    const params = Object.freeze({
      standardParams: parameters,
      providerOptions: Object.freeze({ anthropic: parameters, openrouter: parameters }),
      bodyParams: parameters
    })
    const model = makeModel({ id: 'anthropic::claude-sonnet-5', providerId: 'anthropic' })

    const result = stripUnsupportedModelParams(params, model)

    const expected = {
      maxOutputTokens: 1024,
      cachedContent: 'kept',
      cached_content: 'kept',
      metadata: { top_k: 'application data' }
    }
    expect(result).toEqual({
      standardParams: expected,
      providerOptions: { anthropic: expected, openrouter: expected },
      bodyParams: expected
    })
  })

  it('omits sampling parameters for a custom Claude model with a spaced 1M marker', () => {
    const apiModelId = 'claude-opus-4-8-fast [1M]'
    const model = makeModel({ id: `custom-proxy::${apiModelId}`, providerId: 'custom-proxy', apiModelId })
    const settings = makeSampling({ temperature: 0.7, enableTopP: true, topP: 0.9 })
    const params = {
      standardParams: { temperature: 0.7, topP: 0.9, topK: 40 },
      providerOptions: { openai: { temperature: 0.7, top_p: 0.9 } },
      bodyParams: { temperature: 0.7, top_p: 0.9, top_k: 40, max_tokens: 4096 }
    }

    expect(getTemperature(settings, model, OFF_REASONING)).toBeUndefined()
    expect(getTopP(settings, model, OFF_REASONING)).toBeUndefined()
    expect(filterStandardParams({ topK: 40, maxOutputTokens: 4096 }, model)).toEqual({ maxOutputTokens: 4096 })
    expect(stripUnsupportedModelParams(params, model)).toEqual({
      standardParams: {},
      providerOptions: { openai: {} },
      bodyParams: { max_tokens: 4096 }
    })
  })

  it('preserves top-k overrides for a Claude model that supports sampling', () => {
    const params = {
      standardParams: { topK: 5 },
      providerOptions: { anthropic: { topK: 5, top_k: 5 } },
      bodyParams: { topK: 5, top_k: 5 }
    }
    const model = makeModel({ id: 'anthropic::claude-sonnet-4-6', providerId: 'anthropic' })

    expect(stripUnsupportedModelParams(params, model)).toEqual({
      standardParams: { topK: 5 },
      providerOptions: { anthropic: { topK: 5, top_k: 5 } },
      bodyParams: { topK: 5, top_k: 5 }
    })
  })

  describe('DashScope Qwen temperature normalization', () => {
    const model = makeModel({ id: 'dashscope::qwen-long', providerId: 'dashscope' })

    it.each([2, 2.0000001, 2.5, 3])(
      'normalizes %j to 1.9 in every request container without mutating inputs',
      (temperature) => {
        const metadata = Object.freeze({ temperature: 2 })
        const values = Object.freeze({ temperature, topP: 0.8, metadata })
        const params = Object.freeze({
          standardParams: values,
          providerOptions: Object.freeze({ dashscope: values, other: values }),
          bodyParams: values
        })
        const result = stripUnsupportedModelParams(params, model)
        expect(result).not.toBe(params)
        expect(result.providerOptions).not.toBe(params.providerOptions)
        for (const container of [result.standardParams, ...Object.values(result.providerOptions), result.bodyParams]) {
          expect(container).not.toBe(values)
          expect(container.temperature).toBe(1.9)
          expect(container.topP).toBe(0.8)
          expect(container.metadata).toBe(metadata)
        }
        expect(values.temperature).toBe(temperature)
        expect(metadata.temperature).toBe(2)
      }
    )

    // Invariant rows pass on both versions; they do not prove the bug was caught.
    it.each([0, 1, 0.7, 1.5, 1.9, 1.99, 1.9999, NaN, Infinity, -Infinity, '2', null, true, {}, -1, -0.1])(
      'preserves %j in every request container',
      (temperature) => {
        const values = { temperature }
        const result = stripUnsupportedModelParams(
          { standardParams: values, providerOptions: { dashscope: values, other: values }, bodyParams: values },
          model
        )
        for (const container of [result.standardParams, ...Object.values(result.providerOptions), result.bodyParams]) {
          expect(container.temperature).toBe(temperature)
        }
      }
    )

    it('does not add absent temperatures', () => {
      const result = stripUnsupportedModelParams(
        { standardParams: {}, providerOptions: { dashscope: {}, other: {} }, bodyParams: {} },
        model
      )
      for (const container of [result.standardParams, ...Object.values(result.providerOptions), result.bodyParams]) {
        expect(container).not.toHaveProperty('temperature')
      }
    })

    it('deletes unsupported temperatures before normalization', () => {
      const result = stripUnsupportedModelParams(
        {
          standardParams: { temperature: 2 },
          providerOptions: { dashscope: { temperature: 2 }, other: { temperature: 2 } },
          bodyParams: { temperature: 2 }
        },
        {
          ...model,
          parameterSupport: {
            temperature: { supported: false, min: 0, max: 2 },
            maxTokens: true,
            stopSequences: true,
            systemMessage: true
          }
        }
      )
      for (const container of [result.standardParams, ...Object.values(result.providerOptions), result.bodyParams]) {
        expect(container).not.toHaveProperty('temperature')
      }
    })

    it.each([
      ['other', 'qwen-long'],
      ['dashscope', 'deepseek-v3'],
      ['dashscope', 'glm-4'],
      ['dashscope', 'kimi-k3']
    ])('preserves temperature for unmatched %s / %s models', (providerId, apiModelId) => {
      const result = stripUnsupportedModelParams(
        {
          standardParams: { temperature: 2 },
          providerOptions: { dashscope: { temperature: 2 }, other: { temperature: 2 } },
          bodyParams: { temperature: 2 }
        },
        makeModel({ id: `${providerId}::${apiModelId}`, providerId, apiModelId })
      )
      for (const container of [result.standardParams, ...Object.values(result.providerOptions), result.bodyParams]) {
        expect(container.temperature).toBe(2)
      }
    })
  })

  it.each([
    ['dashscope', 'qwen-long', 2, 1.9],
    ['zhipu', 'glm-5.1', 1.5, 1]
  ])(
    'applies the %s preset constraints to a copied provider with temperature %j',
    (presetProviderId, apiModelId, temperature, expected) => {
      const providerId = 'copied-provider-uuid'
      const model = makeModel({ id: `${providerId}::${apiModelId}`, providerId, apiModelId })
      const result = stripUnsupportedModelParams(
        { standardParams: { temperature }, providerOptions: {}, bodyParams: { temperature } },
        model,
        { id: providerId, presetProviderId }
      )
      expect(result.standardParams.temperature).toBe(expected)
      expect(result.bodyParams.temperature).toBe(expected)
    }
  )

  it.each(['gemini-4-argon', 'google/gemini-4-argon', 'models/gemini-4-argon'])(
    'removes Argon sampling and explicit cache references after overrides for %s',
    (apiModelId) => {
      const parameters = Object.freeze({
        temperature: 0.5,
        topP: 0.8,
        top_p: 0.8,
        topK: 40,
        top_k: 40,
        cachedContent: 'cachedContents/old',
        cached_content: 'cachedContents/old',
        maxOutputTokens: 131072,
        continuationToken: 'resume',
        thinkingConfig: { thinkingLevel: 'medium' },
        metadata: { top_k: 'application data' }
      })
      const model = makeModel({ id: `custom::${apiModelId}`, apiModelId })
      const cleaned = stripUnsupportedModelParams(
        {
          standardParams: parameters,
          providerOptions: { google: parameters, vertex: parameters },
          bodyParams: parameters
        },
        model
      )
      const expected = {
        maxOutputTokens: 131072,
        continuationToken: 'resume',
        thinkingConfig: { thinkingLevel: 'medium' },
        metadata: { top_k: 'application data' }
      }
      expect(cleaned).toEqual({
        standardParams: expected,
        providerOptions: { google: expected, vertex: expected },
        bodyParams: expected
      })
      expect(getTemperature(makeSampling(), model, OMIT_REASONING)).toBeUndefined()
      expect(getTopP(makeSampling({ enableTopP: true }), model, OMIT_REASONING)).toBeUndefined()
      expect(parameters.cachedContent).toBe('cachedContents/old')
    }
  )

  it.each(['gemini-3-pro', 'google/gemini-3-pro', 'models/gemini-3-pro', 'gemini-flash-latest'])(
    'removes Gemini 3.x top-k overrides from every request container for %s',
    (apiModelId) => {
      const parameters = Object.freeze({
        temperature: 0.5,
        topP: 0.8,
        top_p: 0.8,
        topK: 40,
        top_k: 40,
        maxOutputTokens: 131072,
        metadata: { top_k: 'application data' }
      })
      const model = makeModel({ id: `gemini::${apiModelId}`, providerId: 'gemini', apiModelId })
      const cleaned = stripUnsupportedModelParams(
        {
          standardParams: parameters,
          providerOptions: { google: parameters, vertex: parameters },
          bodyParams: parameters
        },
        model
      )
      const expected = {
        maxOutputTokens: 131072,
        metadata: { top_k: 'application data' }
      }
      expect(cleaned).toEqual({
        standardParams: expected,
        providerOptions: { google: expected, vertex: expected },
        bodyParams: expected
      })
      expect(parameters.topK).toBe(40)
      expect(parameters.top_k).toBe(40)
    }
  )

  it.each([
    { temperature: false, topP: false, standard: {}, wire: {} },
    { temperature: false, topP: true, standard: { topP: 0.8 }, wire: { topP: 0.8, top_p: 0.8 } },
    { temperature: true, topP: false, standard: { temperature: 0.3 }, wire: { temperature: 0.3 } },
    {
      temperature: true,
      topP: true,
      standard: { temperature: 0.3, topP: 0.8 },
      wire: { temperature: 0.3, topP: 0.8, top_p: 0.8 }
    },
    {
      temperature: undefined,
      topP: undefined,
      standard: { temperature: 0.3, topP: 0.8 },
      wire: { temperature: 0.3, topP: 0.8, top_p: 0.8 }
    }
  ])(
    'enforces temperature=$temperature and topP=$topP independently without mutating inputs',
    ({ temperature, topP, standard, wire }) => {
      const model = makeModel({
        parameterSupport: {
          temperature: temperature === undefined ? undefined : { supported: temperature, min: 0, max: 1 },
          topP: topP === undefined ? undefined : { supported: topP, min: 0, max: 1 },
          maxTokens: true,
          stopSequences: true,
          systemMessage: true
        }
      })
      const standardParams = Object.freeze({ temperature: 0.3, topP: 0.8, maxOutputTokens: 100 })
      const wireParams = Object.freeze({
        temperature: 0.3,
        topP: 0.8,
        top_p: 0.8,
        user: 'kept',
        metadata: Object.freeze({ temperature: 'business data', top_p: 42 })
      })
      const params = Object.freeze({
        standardParams,
        providerOptions: Object.freeze({ openai: wireParams, other: wireParams }),
        bodyParams: wireParams
      })
      const result = stripUnsupportedModelParams(params, model)
      expect(result.standardParams).toEqual({ ...standard, maxOutputTokens: 100 })
      const expectedWire = {
        ...wire,
        user: 'kept',
        metadata: { temperature: 'business data', top_p: 42 }
      }
      expect(result.providerOptions).toEqual({ openai: expectedWire, other: expectedWire })
      expect(result.bodyParams).toEqual(expectedWire)
      expect(stripUnsupportedModelParams(result, model)).toEqual(result)
    }
  )

  it('removes temperature and topP overrides for namespaced OpenAI reasoning models when reasoning is active without mutating inputs', () => {
    const parameters = Object.freeze({
      temperature: 0.7,
      topP: 0.9,
      top_p: 0.9,
      maxOutputTokens: 1024,
      metadata: Object.freeze({ temperature: 'kept', top_p: 42 })
    })
    const params = Object.freeze({
      standardParams: parameters,
      providerOptions: Object.freeze({ openai: parameters, other: parameters }),
      bodyParams: parameters
    })
    const model = makeModel({ id: 'cherryin::openai/gpt-5.5', providerId: 'cherryin', apiModelId: 'openai/gpt-5.5' })

    const activeResult = stripUnsupportedModelParams(params, model, undefined, EFFORT_REASONING)

    const expected = {
      maxOutputTokens: 1024,
      metadata: { temperature: 'kept', top_p: 42 }
    }
    expect(activeResult).toEqual({
      standardParams: expected,
      providerOptions: { openai: expected, other: expected },
      bodyParams: expected
    })
    expect(parameters.temperature).toBe(0.7)
    expect(parameters.topP).toBe(0.9)
    expect(parameters.top_p).toBe(0.9)
  })

  it.each([OFF_REASONING, undefined])(
    'preserves temperature and topP overrides for namespaced OpenAI reasoning models when reasoning is %j',
    (reasoning) => {
      const parameters = { temperature: 0.7, topP: 0.9, top_p: 0.9, maxOutputTokens: 1024 }
      const params = {
        standardParams: parameters,
        providerOptions: { openai: parameters },
        bodyParams: parameters
      }
      const model = makeModel({ id: 'cherryin::openai/gpt-5.5', providerId: 'cherryin', apiModelId: 'openai/gpt-5.5' })

      expect(stripUnsupportedModelParams(params, model, undefined, reasoning)).toEqual(params)
    }
  )
  it.each([
    'openai::gpt-5',
    'cherryin::openai/gpt-5-codex',
    'cherryin::openai/gpt-5-nano',
    'openai::gpt-5-2025-08-07',
    'openrouter::openai/gpt-5',
    'openrouter::openai/gpt-5-mini',
    'openrouter::openai/gpt-5.1-codex',
    'openrouter::openai/gpt-5.2-codex',
    'openrouter::openai/gpt-5.2-pro',
    'openrouter::openai/gpt-5.4-pro',
    'openrouter::openai/gpt-5.5-pro',
    'openrouter::openai/o3',
    'gateway::openai/o4-mini',
    'cherryin::openai/gpt-6-sol',
    'cherryin::openai/gpt-6-luna',
    'openrouter::openai/gpt-6.1-terra-pro',
    'openrouter::openai/o3:online',
    'openai::gpt-5-1-codex',
    'openai::o1'
  ] as const)(
    'omits temperature and topP for always-omitted OpenAI reasoning model %s even when reasoning is omitted or off',
    (id) => {
      const parameters = { temperature: 0.7, topP: 0.9, top_p: 0.9, maxOutputTokens: 1024 }
      const params = {
        standardParams: parameters,
        providerOptions: { openai: parameters },
        bodyParams: parameters
      }
      const model = makeModel({ id })

      for (const reasoning of [OMIT_REASONING, OFF_REASONING, undefined] as const) {
        expect(stripUnsupportedModelParams(params, model, undefined, reasoning)).toEqual({
          standardParams: { maxOutputTokens: 1024 },
          providerOptions: { openai: { maxOutputTokens: 1024 } },
          bodyParams: { maxOutputTokens: 1024 }
        })
      }
    }
  )

  it.each([
    { id: 'openai::gpt-5.2-chat-latest', selectableEfforts: ['medium'] },
    { id: 'openai::gpt-5.4-custom', selectableEfforts: ['low', 'medium'] }
  ] as const)('omits sampling for $id when selectableEfforts excludes none', ({ id, selectableEfforts }) => {
    const parameters = { temperature: 0.7, topP: 0.9, top_p: 0.9, maxOutputTokens: 1024 }
    const params = {
      standardParams: parameters,
      providerOptions: { openai: parameters },
      bodyParams: parameters
    }
    const model = makeModel({
      id,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: [...selectableEfforts] }],
        selectableEfforts: [...selectableEfforts]
      }
    })

    for (const reasoning of [OMIT_REASONING, OFF_REASONING] as const) {
      expect(stripUnsupportedModelParams(params, model, undefined, reasoning)).toEqual({
        standardParams: { maxOutputTokens: 1024 },
        providerOptions: { openai: { maxOutputTokens: 1024 } },
        bodyParams: { maxOutputTokens: 1024 }
      })
    }
  })

  it.each([
    'cherryin::openai/gpt-5.3-codex',
    'cherryin::openai/gpt-5.6-luna-pro',
    'cherryin::openai/gpt-5.5',
    'cherryin::openai/gpt-5.6-luna'
  ] as const)(
    'preserves sampling on off/omit and strips on active reasoning for %s when selectableEfforts includes none',
    (id) => {
      const parameters = { temperature: 0.7, topP: 0.9, top_p: 0.9, maxOutputTokens: 1024 }
      const params = {
        standardParams: parameters,
        providerOptions: { openai: parameters },
        bodyParams: parameters
      }
      const model = makeModel({
        id,
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }],
          selectableEfforts: ['none', 'low', 'medium', 'high']
        }
      })

      expect(stripUnsupportedModelParams(params, model, undefined, OFF_REASONING)).toEqual(params)
      expect(stripUnsupportedModelParams(params, model, undefined, OMIT_REASONING)).toEqual(params)
      for (const reasoning of [EFFORT_REASONING, AUTO_REASONING] as const) {
        expect(stripUnsupportedModelParams(params, model, undefined, reasoning)).toEqual({
          standardParams: { maxOutputTokens: 1024 },
          providerOptions: { openai: { maxOutputTokens: 1024 } },
          bodyParams: { maxOutputTokens: 1024 }
        })
      }
    }
  )

  it.each([
    'custom::openai:gpt-5.5',
    'openrouter::openai/gpt-5.5:online',
    'openrouter::openai/gpt-5.5:nitro',
    'openrouter::openai/gpt-5.5:floor',
    'openrouter::openai/gpt-5.5:exacto',
    'custom::openai:gpt-5.5:online',
    'openrouter::openai/gpt-5.5:free',
    'custom::openai/gpt-5.5:cloud',
    'custom::openai/gpt-5.5(free)',
    'openai::gpt-5-5',
    'openai::gpt-5.1-2025-11-13'
  ] as const)('normalizes namespaced and route-suffixed ID %s when stripping active reasoning sampling', (id) => {
    const parameters = { temperature: 0.7, topP: 0.9, top_p: 0.9, maxOutputTokens: 1024 }
    const params = {
      standardParams: parameters,
      providerOptions: { openai: parameters },
      bodyParams: parameters
    }
    const model = makeModel({ id })

    expect(stripUnsupportedModelParams(params, model, undefined, EFFORT_REASONING)).toEqual({
      standardParams: { maxOutputTokens: 1024 },
      providerOptions: { openai: { maxOutputTokens: 1024 } },
      bodyParams: { maxOutputTokens: 1024 }
    })
    expect(stripUnsupportedModelParams(params, model, undefined, OFF_REASONING)).toEqual(params)
  })

  it.each([
    'openai::gpt-5-chat',
    'openai::gpt-5-chat-latest',
    'openai::gpt-5.1-chat',
    'openai::gpt-5.1-chat-latest',
    'openrouter::openai/gpt-5.2-chat',
    'openai::gpt-5.3-chat-latest',
    'openrouter::openai/gpt-5-image-mini',
    'openrouter::openai/gpt-5.4-image-2',
    'openrouter::openai/gpt-oss-120b',
    'openai::gpt-4o',
    'openai::gpt-4.1',
    'dashscope::qwen3-max',
    'cherryin::deepseek/deepseek-v3.2',
    'ark::doubao-seed-2-1-pro-260628'
  ] as const)('preserves sampling for non-excluded or non-OpenAI model %s even when reasoning is active', (id) => {
    const parameters = { temperature: 0.7, topP: 0.9, top_p: 0.9, maxOutputTokens: 1024 }
    const params = {
      standardParams: parameters,
      providerOptions: { openai: parameters },
      bodyParams: parameters
    }
    const model = makeModel({ id, capabilities: [MODEL_CAPABILITY.REASONING] })

    expect(stripUnsupportedModelParams(params, model, undefined, EFFORT_REASONING)).toEqual(params)
  })

  it('omits sampling on omit when a GPT-5.1+ OpenAI reasoning model declares an active defaultEffort', () => {
    const parameters = { temperature: 0.7, topP: 0.9, top_p: 0.9, maxOutputTokens: 1024 }
    const params = {
      standardParams: parameters,
      providerOptions: { openai: parameters },
      bodyParams: parameters
    }
    const model = makeModel({
      id: 'cherryin::openai/gpt-5.5',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium'] }],
        selectableEfforts: ['none', 'low', 'medium'],
        defaultEffort: 'medium'
      }
    })

    for (const reasoning of [OMIT_REASONING, EFFORT_REASONING] as const) {
      expect(stripUnsupportedModelParams(params, model, undefined, reasoning)).toEqual({
        standardParams: { maxOutputTokens: 1024 },
        providerOptions: { openai: { maxOutputTokens: 1024 } },
        bodyParams: { maxOutputTokens: 1024 }
      })
    }
    expect(stripUnsupportedModelParams(params, model, undefined, OFF_REASONING)).toEqual(params)
  })

  it('distinguishes userDefaultReasoningEffort from catalog control default on omit', () => {
    const parameters = { temperature: 0.7, topP: 0.9, top_p: 0.9, maxOutputTokens: 1024 }
    const params = {
      standardParams: parameters,
      providerOptions: { openai: parameters },
      bodyParams: parameters
    }
    const userPrefModel = makeModel({
      id: 'cherryin::openai/gpt-5.5',
      capabilities: [MODEL_CAPABILITY.REASONING],
      userDefaultReasoningEffort: 'medium',
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium'] }],
        selectableEfforts: ['none', 'low', 'medium'],
        defaultEffort: 'medium'
      }
    })
    expect(stripUnsupportedModelParams(params, userPrefModel, undefined, OMIT_REASONING)).toEqual(params)

    const catalogDefaultModel = makeModel({
      id: 'cherryin::openai/gpt-5.5',
      capabilities: [MODEL_CAPABILITY.REASONING],
      userDefaultReasoningEffort: 'medium',
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium'], default: 'medium' }],
        selectableEfforts: ['none', 'low', 'medium'],
        defaultEffort: 'medium'
      }
    })
    expect(stripUnsupportedModelParams(params, catalogDefaultModel, undefined, OMIT_REASONING)).toEqual({
      standardParams: { maxOutputTokens: 1024 },
      providerOptions: { openai: { maxOutputTokens: 1024 } },
      bodyParams: { maxOutputTokens: 1024 }
    })
    expect(stripUnsupportedModelParams(params, catalogDefaultModel, undefined, OFF_REASONING)).toEqual(params)
  })
})

describe('getTemperature', () => {
  it('returns undefined when enableTemperature is false', () => {
    const a = makeSampling({ enableTemperature: false, temperature: 0.7 })
    expect(getTemperature(a, makeModel(), OMIT_REASONING)).toBeUndefined()
  })

  it('returns the temperature when the model supports it', () => {
    const a = makeSampling({ temperature: 0.5 })
    expect(getTemperature(a, makeModel(), OMIT_REASONING)).toBe(0.5)
  })

  it('disables temperature from the request snapshot even when the persisted effort is default', () => {
    const a = makeSampling({ temperature: 0.8, reasoning_effort: 'default' })
    // `isClaudeReasoningModel` = Anthropic vendor + REASONING capability
    // (the registry sets the capability via `inferClaudeReasoningFromId`;
    // tests have to populate it explicitly because they bypass the registry).
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5-20250101',
      providerId: 'anthropic',
      capabilities: [MODEL_CAPABILITY.REASONING]
    })
    expect(getTemperature(a, model, EFFORT_REASONING)).toBeUndefined()
  })

  it('keeps temperature from the request snapshot even when the persisted effort is high', () => {
    const a = makeSampling({ temperature: 0.8, reasoning_effort: 'high' })
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5-20250101',
      providerId: 'anthropic',
      capabilities: [MODEL_CAPABILITY.REASONING]
    })
    expect(getTemperature(a, model, OFF_REASONING)).toBe(0.8)
  })

  it('clamps temperature to 1 for isMaxTemperatureOneModel', () => {
    // `isMaxTemperatureOneModel` first reads `parameterSupport.temperature.max`;
    // its id-based fallback covers `claude/glm/kimi/moonshot` only — gpt-4o
    // is classified by the registry, not the fallback, so the test has to
    // declare the parameter support explicitly.
    const a = makeSampling({ temperature: 1.5 })
    const model = makeModel({
      id: 'openai::gpt-4o',
      parameterSupport: {
        temperature: { supported: true, min: 0, max: 1 },
        maxTokens: true,
        stopSequences: true,
        systemMessage: true
      }
    })
    expect(getTemperature(a, model, OMIT_REASONING)).toBe(1)
  })

  it('omits temperature when the resolved provider-model marks it unsupported', () => {
    const a = makeSampling({ temperature: 0.7 })
    const model = makeModel({
      id: 'moonshot::kimi-k2-6',
      providerId: 'moonshot',
      parameterSupport: {
        temperature: { supported: false, min: 0, max: 1 },
        maxTokens: true,
        stopSequences: true,
        systemMessage: true
      }
    })

    expect(getTemperature(a, model, OMIT_REASONING)).toBeUndefined()
  })

  it.each(['kimi-k2.5', 'kimi-k2.7-code', 'kimi-k3'])(
    'does not infer Moonshot temperature constraints for a third-party %s model',
    (id) => {
      const a = makeSampling({ temperature: 0.7 })
      expect(getTemperature(a, makeModel({ id: `third-party::${id}` }), OMIT_REASONING)).toBe(0.7)
    }
  )

  it('disables temperature for Gemini 3.x models', () => {
    const a = makeSampling({ temperature: 0.8 })
    const model = makeModel({ id: 'gemini::gemini-3-pro' })
    expect(getTemperature(a, model, OMIT_REASONING)).toBeUndefined()
  })

  it('disables temperature for Claude Opus 4.7 models', () => {
    const a = makeSampling({ temperature: 0.8 })
    const model = makeModel({ id: 'anthropic::claude-opus-4-7-20260101', providerId: 'anthropic' })
    expect(getTemperature(a, model, OMIT_REASONING)).toBeUndefined()
  })

  it.each([
    'anthropic::claude-opus-4-8',
    'anthropic::claude-opus-5',
    'anthropic::claude-sonnet-5',
    'anthropic::claude-fable-5-1',
    'aws-bedrock::anthropic.claude-opus-4-8-v1:0',
    'openrouter::anthropic/claude-sonnet-5'
  ] as const)('disables temperature for newer Claude model %s', (id) => {
    const a = makeSampling({ temperature: 0.8 })
    expect(getTemperature(a, makeModel({ id }), OMIT_REASONING)).toBeUndefined()
  })

  it.each(['anthropic::claude-opus-4-6', 'anthropic::claude-sonnet-4-6', 'anthropic::claude-opus-4-20250514'] as const)(
    'keeps temperature for %s',
    (id) => {
      const a = makeSampling({ temperature: 0.8 })
      expect(getTemperature(a, makeModel({ id }), OMIT_REASONING)).toBe(0.8)
    }
  )

  it.each([
    {
      id: 'cherryin::openai/gpt-5.5',
      providerId: 'cherryin',
      apiModelId: 'openai/gpt-5.5',
      reasoning: EFFORT_REASONING
    },
    { id: 'cherryin::openai/gpt-5.5', providerId: 'cherryin', apiModelId: 'openai/gpt-5.5', reasoning: AUTO_REASONING },
    {
      id: 'cherryin::openai/gpt-5.6-luna',
      providerId: 'cherryin',
      apiModelId: 'openai/gpt-5.6-luna',
      reasoning: EFFORT_REASONING
    },
    { id: 'openai::gpt-5', providerId: 'openai', apiModelId: 'gpt-5', reasoning: EFFORT_REASONING },
    { id: 'openrouter::openai/o3', providerId: 'openrouter', apiModelId: 'openai/o3', reasoning: EFFORT_REASONING },
    {
      id: 'cherryin::openai/gpt-6-sol',
      providerId: 'cherryin',
      apiModelId: 'openai/gpt-6-sol',
      reasoning: EFFORT_REASONING
    }
  ] as const)(
    'omits temperature for OpenAI reasoning model $id when reasoning is $reasoning.kind',
    ({ id, providerId, apiModelId, reasoning }) => {
      const a = makeSampling({ temperature: 0.7 })
      const model = makeModel({ id, providerId, apiModelId })
      expect(getTemperature(a, model, reasoning)).toBeUndefined()
    }
  )

  it.each([
    { id: 'cherryin::openai/gpt-5.5', providerId: 'cherryin', apiModelId: 'openai/gpt-5.5', reasoning: OFF_REASONING },
    { id: 'cherryin::openai/gpt-5.5', providerId: 'cherryin', apiModelId: 'openai/gpt-5.5', reasoning: OMIT_REASONING },
    {
      id: 'cherryin::openai/gpt-5.6-luna',
      providerId: 'cherryin',
      apiModelId: 'openai/gpt-5.6-luna',
      reasoning: OFF_REASONING
    },
    {
      id: 'cherryin::openai/gpt-5.6-luna',
      providerId: 'cherryin',
      apiModelId: 'openai/gpt-5.6-luna',
      reasoning: OMIT_REASONING
    }
  ] as const)(
    'preserves temperature for $id when reasoning is $reasoning.kind',
    ({ id, providerId, apiModelId, reasoning }) => {
      const a = makeSampling({ temperature: 0.7 })
      const model = makeModel({ id, providerId, apiModelId })
      expect(getTemperature(a, model, reasoning)).toBe(0.7)
    }
  )

  it.each([
    'openai::gpt-5',
    'cherryin::openai/gpt-5-codex',
    'cherryin::openai/gpt-5-nano',
    'openai::gpt-5-2025-08-07',
    'openrouter::openai/gpt-5',
    'openrouter::openai/gpt-5-mini',
    'openrouter::openai/gpt-5.1-codex',
    'openrouter::openai/gpt-5.2-codex',
    'openrouter::openai/gpt-5.2-pro',
    'openrouter::openai/gpt-5.4-pro',
    'openrouter::openai/gpt-5.5-pro',
    'openrouter::openai/o3',
    'gateway::openai/o4-mini',
    'cherryin::openai/gpt-6-sol',
    'cherryin::openai/gpt-6-luna',
    'openrouter::openai/gpt-6.1-terra-pro',
    'openrouter::openai/o3:online',
    'openai::gpt-5-1-codex',
    'openai::o1'
  ] as const)('omits temperature for always-omitted OpenAI reasoning model %s on omit and off', (id) => {
    const a = makeSampling({ temperature: 0.7 })
    const model = makeModel({ id })
    expect(getTemperature(a, model, OMIT_REASONING)).toBeUndefined()
    expect(getTemperature(a, model, OFF_REASONING)).toBeUndefined()
  })

  it.each([
    'custom::openai:gpt-5.5',
    'openrouter::openai/gpt-5.5:online',
    'openrouter::openai/gpt-5.5:nitro',
    'openrouter::openai/gpt-5.5:floor',
    'openrouter::openai/gpt-5.5:exacto',
    'custom::openai:gpt-5.5:online',
    'openrouter::openai/gpt-5.5:free',
    'custom::openai/gpt-5.5:cloud',
    'custom::openai/gpt-5.5(free)',
    'openai::gpt-5-5',
    'openai::gpt-5.1-2025-11-13'
  ] as const)('omits temperature for normalized OpenAI reasoning ID %s when active and keeps it when off', (id) => {
    const a = makeSampling({ temperature: 0.7 })
    const model = makeModel({ id })
    expect(getTemperature(a, model, EFFORT_REASONING)).toBeUndefined()
    expect(getTemperature(a, model, OFF_REASONING)).toBe(0.7)
  })

  it.each([
    ['dashscope::qwen3-max', 'dashscope', 'qwen3-max'],
    ['cherryin::deepseek/deepseek-v3.2', 'cherryin', 'deepseek/deepseek-v3.2'],
    ['ark::doubao-seed-2-1-pro-260628', 'ark', 'doubao-seed-2-1-pro-260628'],
    ['openrouter::openai/gpt-oss-120b', 'openrouter', 'openai/gpt-oss-120b'],
    ['openai::gpt-5-chat', 'openai', 'gpt-5-chat'],
    ['openai::gpt-5-chat-latest', 'openai', 'gpt-5-chat-latest'],
    ['openai::gpt-5.1-chat', 'openai', 'gpt-5.1-chat'],
    ['openai::gpt-5.1-chat-latest', 'openai', 'gpt-5.1-chat-latest'],
    ['openrouter::openai/gpt-5.2-chat', 'openrouter', 'openai/gpt-5.2-chat'],
    ['openai::gpt-5.3-chat-latest', 'openai', 'gpt-5.3-chat-latest'],
    ['openrouter::openai/gpt-5-image-mini', 'openrouter', 'openai/gpt-5-image-mini'],
    ['openrouter::openai/gpt-5.4-image-2', 'openrouter', 'openai/gpt-5.4-image-2'],
    ['openai::gpt-4o', 'openai', 'gpt-4o'],
    ['openai::gpt-4.1', 'openai', 'gpt-4.1']
  ] as const)('preserves temperature for %s when reasoning is active', (id, providerId, apiModelId) => {
    const a = makeSampling({ temperature: 0.7 })
    const model = makeModel({ id, providerId, apiModelId, capabilities: [MODEL_CAPABILITY.REASONING] })
    expect(getTemperature(a, model, EFFORT_REASONING)).toBe(0.7)
  })

  it('omits temperature on omit when a GPT-5.1+ OpenAI reasoning model declares an active defaultEffort', () => {
    const a = makeSampling({ temperature: 0.7 })
    const model = makeModel({
      id: 'cherryin::openai/gpt-5.3-codex',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium'] }],
        selectableEfforts: ['none', 'low', 'medium'],
        defaultEffort: 'medium'
      }
    })
    expect(getTemperature(a, model, OMIT_REASONING)).toBeUndefined()
    expect(getTemperature(a, model, EFFORT_REASONING)).toBeUndefined()
    expect(getTemperature(a, model, OFF_REASONING)).toBe(0.7)
  })
})

describe('getTopP', () => {
  it('returns undefined when enableTopP is false', () => {
    const a = makeSampling({ enableTopP: false, topP: 0.9 })
    expect(getTopP(a, makeModel(), OMIT_REASONING)).toBeUndefined()
  })

  it('returns topP when enabled', () => {
    const a = makeSampling({ enableTopP: true, topP: 0.9 })
    expect(getTopP(a, makeModel(), OMIT_REASONING)).toBe(0.9)
  })

  it('omits topP when the resolved provider-model marks it unsupported', () => {
    const a = makeSampling({ enableTopP: true, topP: 1 })
    const model = makeModel({
      id: 'moonshot::kimi-k3',
      providerId: 'moonshot',
      parameterSupport: {
        topP: { supported: false, min: 0, max: 1 },
        maxTokens: true,
        stopSequences: true,
        systemMessage: true
      }
    })

    expect(getTopP(a, model, OMIT_REASONING)).toBeUndefined()
  })

  it.each(['kimi-k2.5', 'kimi-k2.7-code', 'kimi-k3'])(
    'does not infer Moonshot topP constraints for a third-party %s model',
    (id) => {
      const a = makeSampling({ enableTopP: true, topP: 1 })
      expect(getTopP(a, makeModel({ id: `third-party::${id}` }), OMIT_REASONING)).toBe(1)
    }
  )

  it('clamps topP to [0.95, 1] from the resolved request reasoning', () => {
    // `enableTemperature: false` — Claude 4.5 has mutually-exclusive
    // temperature/topP (`isTemperatureTopPMutuallyExclusiveModel`); leaving
    // both enabled would short-circuit topP via the exclusivity branch and
    // never reach the reasoning-clamp path under test.
    const a = makeSampling({ enableTemperature: false, enableTopP: true, topP: 0.5, reasoning_effort: 'high' })
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5-20250101',
      providerId: 'anthropic',
      capabilities: [MODEL_CAPABILITY.REASONING]
    })
    expect(getTopP(a, model, EFFORT_REASONING)).toBe(0.95)
  })

  it('omits topP when temperature is enabled for Claude 4.5 carrying [1m]', () => {
    const a = makeSampling({ enableTemperature: true, enableTopP: true, topP: 0.8 })
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5-20250101[1m]',
      providerId: 'anthropic'
    })
    expect(getTopP(a, model, OMIT_REASONING)).toBeUndefined()
  })

  it('disables topP for Gemini 3.x models', () => {
    const a = makeSampling({ enableTopP: true, topP: 0.8 })
    const model = makeModel({ id: 'gemini::gemini-3-pro' })
    expect(getTopP(a, model, OMIT_REASONING)).toBeUndefined()
  })

  it('disables topP for Claude Opus 4.7 models', () => {
    const a = makeSampling({ enableTopP: true, topP: 0.8 })
    const model = makeModel({ id: 'anthropic::claude-opus-4-7-20260101', providerId: 'anthropic' })
    expect(getTopP(a, model, OMIT_REASONING)).toBeUndefined()
  })

  it.each([
    'anthropic::claude-opus-4-8',
    'anthropic::claude-opus-5',
    'anthropic::claude-sonnet-5',
    'anthropic::claude-fable-5-1',
    'aws-bedrock::anthropic.claude-opus-4-8-v1:0',
    'openrouter::anthropic/claude-sonnet-5'
  ] as const)('disables topP for newer Claude model %s', (id) => {
    const a = makeSampling({ enableTemperature: false, enableTopP: true, topP: 0.8 })
    expect(getTopP(a, makeModel({ id }), OMIT_REASONING)).toBeUndefined()
  })

  it('omits topP for namespaced OpenAI reasoning models when reasoning is active', () => {
    const a = makeSampling({ enableTemperature: false, enableTopP: true, topP: 0.9 })
    const model = makeModel({ id: 'cherryin::openai/gpt-5.5', providerId: 'cherryin', apiModelId: 'openai/gpt-5.5' })
    expect(getTopP(a, model, EFFORT_REASONING)).toBeUndefined()
  })

  it('preserves topP for namespaced OpenAI reasoning models when reasoning is off', () => {
    const a = makeSampling({ enableTemperature: false, enableTopP: true, topP: 0.9 })
    const model = makeModel({ id: 'cherryin::openai/gpt-5.5', providerId: 'cherryin', apiModelId: 'openai/gpt-5.5' })
    expect(getTopP(a, model, OFF_REASONING)).toBe(0.9)
  })

  it.each([
    'openai::gpt-5',
    'cherryin::openai/gpt-5-codex',
    'openrouter::openai/o3:online',
    'cherryin::openai/gpt-6-sol',
    'cherryin::openai/gpt-6-luna'
  ] as const)('omits topP for always-omitted OpenAI reasoning model %s on omit and off', (id) => {
    const a = makeSampling({ enableTemperature: false, enableTopP: true, topP: 0.9 })
    const model = makeModel({ id })
    expect(getTopP(a, model, OMIT_REASONING)).toBeUndefined()
    expect(getTopP(a, model, OFF_REASONING)).toBeUndefined()
  })

  it('omits topP for OpenAI reasoning model when selectableEfforts excludes none', () => {
    const a = makeSampling({ enableTemperature: false, enableTopP: true, topP: 0.9 })
    const model = makeModel({
      id: 'openai::gpt-5.2-chat-latest',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['medium'] }],
        selectableEfforts: ['medium']
      }
    })
    expect(getTopP(a, model, OMIT_REASONING)).toBeUndefined()
  })

  it('omits topP on omit when a GPT-5.1+ OpenAI reasoning model declares an active defaultEffort', () => {
    const a = makeSampling({ enableTemperature: false, enableTopP: true, topP: 0.9 })
    const model = makeModel({
      id: 'cherryin::openai/gpt-5.3-codex',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'medium'] }],
        selectableEfforts: ['none', 'low', 'medium'],
        defaultEffort: 'medium'
      }
    })
    expect(getTopP(a, model, OMIT_REASONING)).toBeUndefined()
    expect(getTopP(a, model, EFFORT_REASONING)).toBeUndefined()
    expect(getTopP(a, model, OFF_REASONING)).toBe(0.9)
  })

  it('preserves topP for non-reasoning GPT-5.x chat and third-party models when reasoning is active', () => {
    const a = makeSampling({ enableTemperature: false, enableTopP: true, topP: 0.9 })
    for (const id of [
      'openai::gpt-5.1-chat',
      'openrouter::openai/gpt-5.2-chat',
      'openai::gpt-5.3-chat-latest',
      'dashscope::qwen3-max'
    ] as const) {
      expect(getTopP(a, makeModel({ id, capabilities: [MODEL_CAPABILITY.REASONING] }), EFFORT_REASONING)).toBe(0.9)
    }
  })
})

describe('filterStandardParams', () => {
  it('drops topK for Gemini 3.x models', () => {
    const model = makeModel({ id: 'gemini::gemini-3-pro' })
    expect(filterStandardParams({ topK: 40, frequencyPenalty: 0.1 }, model)).toEqual({ frequencyPenalty: 0.1 })
  })

  it('drops topK for Claude Opus 4.7 models', () => {
    const model = makeModel({ id: 'anthropic::claude-opus-4-7-20260101', providerId: 'anthropic' })
    expect(filterStandardParams({ topK: 40, frequencyPenalty: 0.1 }, model)).toEqual({ frequencyPenalty: 0.1 })
  })

  it.each(['anthropic::claude-opus-4-8', 'anthropic::claude-sonnet-5-5', 'anthropic::claude-fable-5-1'] as const)(
    'drops topK for newer Claude model %s',
    (id) => {
      expect(filterStandardParams({ topK: 40, frequencyPenalty: 0.1 }, makeModel({ id }))).toEqual({
        frequencyPenalty: 0.1
      })
    }
  )

  it('keeps topK for other models', () => {
    const input = { topK: 40 }
    expect(filterStandardParams(input, makeModel())).toEqual(input)
  })
})

describe('adjustMaxOutputTokensForReasoning', () => {
  it('preserves an undefined max output limit', () => {
    expect(adjustMaxOutputTokensForReasoning(undefined, 'anthropic-messages', NO_BUDGET)).toBeUndefined()
  })

  it('does not subtract a budget for non-Anthropic endpoints', () => {
    expect(adjustMaxOutputTokensForReasoning(8000, 'openai-chat-completions', { budgetTokens: 4000 })).toBe(8000)
  })

  it('subtracts an explicit thinking budget for Anthropic Messages regardless of model family', () => {
    expect(adjustMaxOutputTokensForReasoning(8000, 'anthropic-messages', { budgetTokens: 4000 })).toBe(4000)
  })

  it('does not subtract when adaptive thinking has no explicit budget', () => {
    expect(adjustMaxOutputTokensForReasoning(8000, 'anthropic-messages', NO_BUDGET)).toBe(8000)
  })

  it('keeps at least one non-thinking output token', () => {
    expect(adjustMaxOutputTokensForReasoning(8000, 'anthropic-messages', { budgetTokens: 8000 })).toBe(1)
  })
})

describe('sampling settings that do not come from an assistant', () => {
  it("are gated by model capability just like an assistant's", () => {
    // Anthropic ids are the id-based `isMaxTemperatureOneModel` fallback.
    const model = makeModel({ id: 'anthropic::claude-3-5-sonnet', providerId: 'anthropic' })

    expect(getTemperature(makeSampling({ temperature: 1.5 }), model, OMIT_REASONING)).toBe(1)
  })
})
