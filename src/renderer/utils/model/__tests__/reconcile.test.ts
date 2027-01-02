import { describe, expect, it } from 'vitest'

import {
  ENDPOINT_TYPE,
  type Model,
  MODEL_CAPABILITY,
  type ModelCapability,
  type RuntimeReasoning
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import {
  canModelUseAssistantWebSearch,
  hasModelBuiltinWebSearch,
  reconcileReasoningEffortForModel,
  reconcileWebSearchForModel,
  resolveModelSwitchSettings,
  resolveReasoningEffortForModel
} from '../reconcile'

const createModel = (capabilities: ModelCapability[] = []): Model => ({
  id: 'provider::model',
  providerId: 'provider',
  apiModelId: 'model',
  name: 'Model',
  capabilities,
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
})

const providerWith = (serverTools: Provider['serverTools']): Provider => ({ id: 'anthropic', serverTools }) as Provider

const reasoningModel = (reasoning: RuntimeReasoning): Model => ({
  ...createModel([MODEL_CAPABILITY.REASONING]),
  reasoning
})

/** Claude 4.6-style native effort vocabulary. */
const EFFORT_MAX: RuntimeReasoning = {
  controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }, { kind: 'toggle' }],
  selectableEfforts: ['low', 'medium', 'high', 'max', 'none']
}

/** Pre-4.6 claude / qwen-style toggle + budget (UI ladder low/medium/high). */
const TOGGLE_BUDGET: RuntimeReasoning = {
  controls: [{ kind: 'budget', min: 1024, max: 64_000 }, { kind: 'toggle' }],
  selectableEfforts: ['none', 'low', 'medium', 'high'],
  thinkingTokenLimits: { min: 1024, max: 64_000 }
}

/** DeepSeek hybrid-style pure toggle (on/off only). */
const TOGGLE_ONLY: RuntimeReasoning = {
  controls: [{ kind: 'toggle' }],
  selectableEfforts: ['none', 'auto']
}

describe('reconcile web search', () => {
  it('does not patch an already-disabled setting', () => {
    expect(reconcileWebSearchForModel(createModel(), { enableWebSearch: false }, undefined)).toBeNull()
  })

  it('rejects enabled web search when the next model cannot consume it', () => {
    const nextModel = createModel()

    expect(canModelUseAssistantWebSearch(nextModel, undefined)).toBe(false)
    expect(reconcileWebSearchForModel(nextModel, { enableWebSearch: true }, undefined)).toEqual({
      enableWebSearch: false
    })
  })

  it('keeps enabled web search for function-calling models', () => {
    const nextModel = createModel([MODEL_CAPABILITY.FUNCTION_CALL])

    expect(canModelUseAssistantWebSearch(nextModel, undefined)).toBe(true)
    expect(
      reconcileWebSearchForModel(nextModel, { enableWebSearch: true }, undefined, { clientSearchAvailable: true })
    ).toBeNull()
  })

  it('drops enabled web search on a function-calling model with no builtin route and no ready client provider', () => {
    const nextModel = createModel([MODEL_CAPABILITY.FUNCTION_CALL])

    expect(reconcileWebSearchForModel(nextModel, { enableWebSearch: true }, undefined)).toEqual({
      enableWebSearch: false
    })
  })

  it('keeps enabled web search on a function-calling model that only has a ready client fetch provider', () => {
    const nextModel = createModel([MODEL_CAPABILITY.FUNCTION_CALL])

    expect(
      reconcileWebSearchForModel(nextModel, { enableWebSearch: true }, undefined, {
        clientSearchAvailable: false,
        clientFetchAvailable: true
      })
    ).toBeNull()
    expect(
      reconcileWebSearchForModel(nextModel, { enableWebSearch: true }, undefined, {
        clientSearchAvailable: false,
        clientFetchAvailable: false
      })
    ).toEqual({ enableWebSearch: false })
  })

  it('applies a no-backend model switch with search off while the saved preference stays readable', () => {
    const next: Model = { ...createModel([MODEL_CAPABILITY.FUNCTION_CALL]), id: 'p::fc' }
    const remembered = { enableWebSearch: true }
    const patch = resolveModelSwitchSettings({
      next,
      nextProvider: undefined,
      currentModelId: 'p::other',
      currentSettings: {},
      remembered,
      clientSearchAvailable: false
    })

    expect(patch?.enableWebSearch).toBe(false)
    expect(remembered).toEqual({ enableWebSearch: true })
  })

  it('treats an implicitly eligible web-search model as built-in only when the provider natively serves it', () => {
    const nextModel: Model = {
      ...createModel(),
      id: 'provider::claude-sonnet-4-6',
      apiModelId: 'claude-sonnet-4-6'
    }

    expect(hasModelBuiltinWebSearch(nextModel, providerWith([]))).toBe(false)
    expect(
      hasModelBuiltinWebSearch(nextModel, providerWith([{ id: 'web-search', modelScope: 'model-dependent' }]))
    ).toBe(true)
  })

  it('treats provider-wide search as built-in for every chat model', () => {
    const nextModel = createModel()

    expect(
      hasModelBuiltinWebSearch(nextModel, providerWith([{ id: 'web-search', modelScope: 'all-chat-models' }]))
    ).toBe(true)
  })
})

describe('reconcile reasoning effort (descriptor-driven, #16598)', () => {
  it('keeps a value the next vocabulary supports', () => {
    expect(reconcileReasoningEffortForModel(reasoningModel(EFFORT_MAX), 'high')).toBeNull()
  })

  it("effort → budget-ladder switch keeps the shared tier ('high' valid in both)", () => {
    expect(reconcileReasoningEffortForModel(reasoningModel(TOGGLE_BUDGET), 'high')).toBeNull()
  })

  it("maps the legacy 'xhigh' alias to the adjacent native 'max' tier", () => {
    expect(reconcileReasoningEffortForModel(reasoningModel(EFFORT_MAX), 'xhigh')).toEqual({
      reasoning_effort: 'max'
    })
  })

  it("ladder → toggle switch parks on the nearest option ('high' → 'auto')", () => {
    expect(reconcileReasoningEffortForModel(reasoningModel(TOGGLE_ONLY), 'high')).toEqual({
      reasoning_effort: 'auto'
    })
  })

  it('switching to a knob-less model clears the effort', () => {
    const fixed = createModel([MODEL_CAPABILITY.REASONING]) // reasons, no descriptor
    expect(reconcileReasoningEffortForModel(fixed, 'high')).toEqual({ reasoning_effort: undefined })
  })

  it('undefined current effort on a capable model settles on default (no forced level)', () => {
    expect(reconcileReasoningEffortForModel(reasoningModel(EFFORT_MAX), undefined)).toEqual({
      reasoning_effort: 'default'
    })
  })

  it('exposes the pure resolved selection for composer-local model switching', () => {
    expect(resolveReasoningEffortForModel(reasoningModel(TOGGLE_ONLY), 'high')).toBe('auto')
  })
})

describe('reconcile web search + reasoning effort pair (#23582)', () => {
  /** GPT-5-style effort vocabulary including the search-incompatible 'minimal'. */
  const GPT5_REASONING: RuntimeReasoning = {
    controls: [{ kind: 'effort', values: ['minimal', 'low', 'medium', 'high'] }],
    selectableEfforts: ['minimal', 'low', 'medium', 'high']
  }

  const gpt5 = (): Model => ({
    ...createModel([MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING]),
    id: 'openai::gpt-5',
    providerId: 'openai',
    apiModelId: 'gpt-5',
    reasoning: GPT5_REASONING
  })

  const openAiProvider = {
    id: 'openai',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
    serverTools: [{ id: 'web-search', modelScope: 'all-chat-models' }]
  } as Provider

  it('drops enabled web search when the effort has no builtin search route', () => {
    expect(
      reconcileWebSearchForModel(gpt5(), { enableWebSearch: true, reasoning_effort: 'minimal' }, openAiProvider)
    ).toEqual({ enableWebSearch: false })
  })

  it('keeps enabled web search for a compatible effort', () => {
    expect(
      reconcileWebSearchForModel(gpt5(), { enableWebSearch: true, reasoning_effort: 'low' }, openAiProvider)
    ).toBeNull()
  })

  it('keeps enabled web search with minimal effort on a non-OpenAI-family provider', () => {
    expect(
      reconcileWebSearchForModel(
        gpt5(),
        { enableWebSearch: true, reasoning_effort: 'minimal' },
        providerWith([{ id: 'web-search', modelScope: 'all-chat-models' }])
      )
    ).toBeNull()
  })

  it('never conflicts on an undefined effort', () => {
    expect(
      reconcileWebSearchForModel(gpt5(), { enableWebSearch: true, reasoning_effort: undefined }, openAiProvider)
    ).toBeNull()
  })

  it('keeps enabled web search at minimal effort when a client search route serves it', () => {
    // `resolveWebToolRoutes` withdraws only the builtin route for the
    // minimal-effort conflict; a ready client search provider still answers.
    expect(
      reconcileWebSearchForModel(gpt5(), { enableWebSearch: true, reasoning_effort: 'minimal' }, openAiProvider, {
        clientSearchAvailable: true
      })
    ).toBeNull()
  })

  it('drops the pair at minimal effort when the model cannot use client tools', () => {
    const noClientTools: Model = { ...gpt5(), capabilities: [MODEL_CAPABILITY.REASONING] }
    expect(
      reconcileWebSearchForModel(
        noClientTools,
        { enableWebSearch: true, reasoning_effort: 'minimal' },
        openAiProvider,
        {
          clientSearchAvailable: true
        }
      )
    ).toEqual({ enableWebSearch: false })
  })
})

describe('resolveModelSwitchSettings (#23582)', () => {
  const GPT5_REASONING: RuntimeReasoning = {
    controls: [{ kind: 'effort', values: ['minimal', 'low', 'medium', 'high'] }],
    selectableEfforts: ['minimal', 'low', 'medium', 'high']
  }

  const gpt5 = (): Model => ({
    ...createModel([MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING]),
    id: 'openai::gpt-5',
    providerId: 'openai',
    apiModelId: 'gpt-5',
    reasoning: GPT5_REASONING
  })

  const openAiProvider = {
    id: 'openai',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
    serverTools: [{ id: 'web-search', modelScope: 'all-chat-models' }]
  } as Provider

  it('reconciles a restored incompatible pair without overwriting it (search off, effort kept)', () => {
    const patch = resolveModelSwitchSettings({
      next: gpt5(),
      nextProvider: openAiProvider,
      currentModelId: 'openai::gpt-4o',
      currentSettings: { enableWebSearch: false },
      remembered: { enableWebSearch: true, reasoning_effort: 'minimal' }
    })

    expect(patch?.enableWebSearch).toBe(false)
    expect(patch?.reasoning_effort).toBe('minimal')
  })

  it('restores a compatible remembered pair as saved', () => {
    const patch = resolveModelSwitchSettings({
      next: gpt5(),
      nextProvider: openAiProvider,
      currentModelId: 'openai::gpt-4o',
      currentSettings: { enableWebSearch: false, reasoning_effort: 'default' },
      remembered: { enableWebSearch: true, reasoning_effort: 'low' }
    })

    expect(patch?.enableWebSearch).toBe(true)
    expect(patch?.reasoning_effort).toBe('low')
  })

  it('falls back to search off and the model default effort with no memory', () => {
    const patch = resolveModelSwitchSettings({
      next: gpt5(),
      nextProvider: openAiProvider,
      currentModelId: 'openai::gpt-4o',
      currentSettings: { enableWebSearch: true, reasoning_effort: 'minimal' },
      remembered: undefined
    })

    expect(patch?.enableWebSearch).toBe(false)
    expect(patch?.reasoning_effort).toBe('default')
  })

  it('evaluates the pair against the reconciled effort, not the stale restored one', () => {
    // 'minimal' is outside the next model's vocabulary, so reconciliation maps
    // it to a supported tier first; the search flag then survives.
    const patch = resolveModelSwitchSettings({
      next: { ...gpt5(), reasoning: EFFORT_MAX },
      nextProvider: openAiProvider,
      currentModelId: 'openai::gpt-4o',
      currentSettings: { enableWebSearch: false },
      remembered: { enableWebSearch: true, reasoning_effort: 'minimal' }
    })

    expect(patch?.reasoning_effort).not.toBe('minimal')
    expect(patch?.enableWebSearch).toBe(true)
  })

  it('preserves remembered search at minimal effort when a client route serves it', () => {
    const patch = resolveModelSwitchSettings({
      next: gpt5(),
      nextProvider: openAiProvider,
      currentModelId: 'openai::gpt-4o',
      currentSettings: { enableWebSearch: false },
      remembered: { enableWebSearch: true, reasoning_effort: 'minimal' },
      clientSearchAvailable: true
    })

    expect(patch?.enableWebSearch).toBe(true)
    expect(patch?.reasoning_effort).toBe('minimal')
  })

  it('ignores a bridged pending effort on a model switch — the restored effort wins', () => {
    // The composer bridges a pending effort mutation (set on the previous
    // model, not yet settled) through extraSettings. That edit belongs to the
    // previous model — the composer's own mutation already persists it there —
    // so the switch restores the target model's remembered effort instead of
    // replacing it, and the pair is reconciled against that restored effort.
    const patch = resolveModelSwitchSettings({
      next: gpt5(),
      nextProvider: openAiProvider,
      currentModelId: 'openai::gpt-4o',
      currentSettings: { enableWebSearch: false },
      remembered: { enableWebSearch: true, reasoning_effort: 'low' },
      extraSettings: { reasoning_effort: 'minimal' }
    })

    expect(patch?.reasoning_effort).toBe('low')
    expect(patch?.enableWebSearch).toBe(true)
  })

  it('lets a bridged pending effort win without a model switch', () => {
    const patch = resolveModelSwitchSettings({
      next: gpt5(),
      nextProvider: openAiProvider,
      currentModelId: 'openai::gpt-5',
      currentSettings: { enableWebSearch: true, reasoning_effort: 'low' },
      remembered: undefined,
      extraSettings: { reasoning_effort: 'high' }
    })

    expect(patch?.reasoning_effort).toBe('high')
  })

  it('reconciles the restored pair against the restored effort, not the bridged pending one', () => {
    const patch = resolveModelSwitchSettings({
      next: gpt5(),
      nextProvider: openAiProvider,
      currentModelId: 'openai::gpt-4o',
      currentSettings: { enableWebSearch: false },
      remembered: { enableWebSearch: true, reasoning_effort: 'minimal' },
      extraSettings: { reasoning_effort: 'low' }
    })

    expect(patch?.reasoning_effort).toBe('minimal')
    expect(patch?.enableWebSearch).toBe(false)
  })

  describe('Gemini function-tool conflict (#23582)', () => {
    const gemini25 = (): Model => ({
      ...createModel([MODEL_CAPABILITY.FUNCTION_CALL]),
      id: 'gemini::gemini-2.5-pro',
      providerId: 'gemini',
      apiModelId: 'gemini-2.5-pro'
    })
    // A Gemini host whose declarations inject Google's native web tools — the
    // thing pre-3 Gemini refuses to mix with function tools.
    const geminiProvider = {
      id: 'gemini',
      serverTools: [{ id: 'web-search', modelScope: 'model-dependent', vendors: ['gemini'] }]
    } as unknown as Provider

    it('drops a restored search flag that would stay active without a route', () => {
      // Saved search ON for Gemini 2.5 in an assistant without MCP tools,
      // then switched to in one with function tools expected: the builtin
      // route is withdrawn, so the flag must not restore while no client
      // route is configured.
      const patch = resolveModelSwitchSettings({
        next: gemini25(),
        nextProvider: geminiProvider,
        currentModelId: 'openai::gpt-4o',
        currentSettings: { enableWebSearch: false },
        remembered: { enableWebSearch: true },
        hasFunctionToolSignals: true
      })

      expect(patch?.enableWebSearch).toBe(false)
    })

    it('restores the same flag when no function tools are expected', () => {
      const patch = resolveModelSwitchSettings({
        next: gemini25(),
        nextProvider: geminiProvider,
        currentModelId: 'openai::gpt-4o',
        currentSettings: { enableWebSearch: false },
        remembered: { enableWebSearch: true }
      })

      expect(patch?.enableWebSearch).toBe(true)
    })

    it('keeps the restored flag under the conflict when a client route serves it', () => {
      const patch = resolveModelSwitchSettings({
        next: gemini25(),
        nextProvider: geminiProvider,
        currentModelId: 'openai::gpt-4o',
        currentSettings: { enableWebSearch: false },
        remembered: { enableWebSearch: true },
        hasFunctionToolSignals: true,
        clientSearchAvailable: true
      })

      expect(patch?.enableWebSearch).toBe(true)
    })

    it('keeps the restored flag when only a client fetch route serves it', () => {
      // The flag carries client fetch as well as search: with the builtin search
      // route withdrawn, dropping it would also drop a fetch that still works.
      const patch = resolveModelSwitchSettings({
        next: gemini25(),
        nextProvider: geminiProvider,
        currentModelId: 'openai::gpt-4o',
        currentSettings: { enableWebSearch: false },
        remembered: { enableWebSearch: true },
        hasFunctionToolSignals: true,
        clientFetchAvailable: true
      })

      expect(patch?.enableWebSearch).toBe(true)
    })
  })

  it('returns undefined for the same model with nothing to restore or reconcile', () => {
    expect(
      resolveModelSwitchSettings({
        next: gpt5(),
        nextProvider: openAiProvider,
        currentModelId: 'openai::gpt-5',
        currentSettings: { enableWebSearch: true, reasoning_effort: 'low' },
        remembered: { enableWebSearch: false, reasoning_effort: 'minimal' }
      })
    ).toBeUndefined()
  })
})
