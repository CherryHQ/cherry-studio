import path from 'node:path'

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { beforeEach, describe, expect, it } from 'vitest'

import {
  inferReasoningControls,
  openaiResponsesSummaryWire,
  REASONING_FORMAT_PROFILES,
  type ReasoningEffort,
  type ReasoningWireProfile
} from '@cherrystudio/provider-registry'
import { readProviderRegistry } from '@cherrystudio/provider-registry/node'

import { makeModel } from '../../__tests__/fixtures'
import { encodeReasoningInvocation, resolveReasoningInvocation } from '../reasoningSerializers'

describe('Claude Opus 5.5 reasoning requests', () => {
  const controls = inferReasoningControls('claude-opus-5-5')
  const model = makeModel({
    id: 'anthropic::claude-opus-5-5',
    reasoning: {
      controls,
      selectableEfforts: controls?.flatMap((control) => (control.kind === 'effort' ? control.values : [])) ?? []
    }
  })
  const profile = REASONING_FORMAT_PROFILES.anthropic.wire

  it('sends xhigh adaptive thinking with visible summaries', () => {
    const invocation = resolveReasoningInvocation({ selection: 'xhigh', model, profile })
    expect(encodeReasoningInvocation(invocation)).toEqual({
      thinking: { type: 'adaptive', display: 'summarized' },
      effort: 'xhigh'
    })
  })

  it('does not send disabled thinking for a saved none selection', () => {
    const invocation = resolveReasoningInvocation({ selection: 'none', model, profile })
    expect(encodeReasoningInvocation(invocation)).toEqual({})
  })
})

const budgetProfile: ReasoningWireProfile = {
  effort: {
    operations: [{ target: 'thinking.budgetTokens', value: { source: 'budget' } }],
    budget: { min: 1024, missing: { type: 'fallback', value: 13_312 }, clampToMaxTokens: true }
  }
}

const model = makeModel({
  reasoning: {
    controls: [{ kind: 'budget', min: 1024, max: 64_000 }],
    selectableEfforts: ['high'],
    thinkingTokenLimits: { min: 1024, max: 64_000 }
  }
})

describe('resolveReasoningInvocation budget constraints', () => {
  it.each([256, 1024])('omits a budget mode when maxTokens=%i cannot satisfy its minimum', (maxTokens) => {
    expect(resolveReasoningInvocation({ selection: 'high', model, profile: budgetProfile, maxTokens })).toEqual({
      kind: 'omit',
      selection: 'high',
      emissions: []
    })
  })

  it('clamps budget below maxTokens while preserving the declared minimum', () => {
    const result = resolveReasoningInvocation({ selection: 'high', model, profile: budgetProfile, maxTokens: 8192 })

    expect(result.kind).toBe('budget')
    expect(result.budgetTokens).toBe(8191)
    expect(result.budgetTokens).toBeGreaterThanOrEqual(1024)
    expect(result.budgetTokens).toBeLessThan(8192)
  })

  it('encodes an audited nested string toggle target', () => {
    const profile: ReasoningWireProfile = {
      auto: {
        operations: [{ target: 'chat_template_kwargs.thinking_mode', value: { source: 'literal', value: 'adaptive' } }]
      }
    }
    const toggleModel = makeModel({
      reasoning: { controls: [{ kind: 'toggle' }], selectableEfforts: ['none', 'auto'] }
    })
    const invocation = resolveReasoningInvocation({ selection: 'auto', model: toggleModel, profile })

    expect(encodeReasoningInvocation(invocation)).toEqual({ chat_template_kwargs: { thinking_mode: 'adaptive' } })
  })

  it('encodes Gemma 4 thinking control as Ollama booleans', () => {
    const controls = inferReasoningControls('gemma4:31b')
    expect(controls).toEqual([{ kind: 'toggle' }])

    const gemma4 = makeModel({
      reasoning: { controls, selectableEfforts: ['none', 'auto'] }
    })
    const profile = REASONING_FORMAT_PROFILES.ollama.wire

    const enabled = resolveReasoningInvocation({ selection: 'auto', model: gemma4, profile })
    const disabled = resolveReasoningInvocation({ selection: 'none', model: gemma4, profile })

    expect(encodeReasoningInvocation(enabled)).toEqual({ think: true })
    expect(encodeReasoningInvocation(disabled)).toEqual({ think: false })
  })
})

// A gateway request carries canonical `auto` (Claude Code's adaptive thinking, Gemini's -1 budget),
// which no model vocabulary contains. The tier the profile substitutes for it is therefore the one
// value that can reach the wire without ever being checked against the model — #20029.
describe('automatic effort against a model that does not declare it', () => {
  const autoWire = (
    autoEffort: ReasoningEffort,
    translations: Partial<Record<ReasoningEffort, ReasoningEffort>> = {}
  ) =>
    ({
      auto: {
        operations: [{ target: 'reasoningEffort', value: { source: 'effort' } }],
        effortMap: { auto: autoEffort, ...translations }
      }
    }) satisfies ReasoningWireProfile

  const withEfforts = (...selectableEfforts: ReasoningEffort[]) =>
    makeModel({ reasoning: { controls: [{ kind: 'effort', values: selectableEfforts }], selectableEfforts } })

  it('sends the nearest declared tier instead of the provider default Kimi K3 rejects', () => {
    const invocation = resolveReasoningInvocation({
      selection: 'auto',
      model: withEfforts('low', 'high', 'max'),
      profile: autoWire('medium')
    })

    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningEffort: 'high' })
  })

  // A profile with no auto mode resolves to its effort one, which carries no tier for `auto`.
  // DashScope's Kimi K3 is shaped this way and would otherwise receive the literal string `auto`.
  describe('a profile whose effort mode has to stand in for auto', () => {
    const effortOnly = {
      effort: { operations: [{ target: 'reasoning_effort', value: { source: 'effort' } }] }
    } satisfies ReasoningWireProfile

    it("falls back to the model's own default tier", () => {
      const model = makeModel({
        reasoning: {
          controls: [{ kind: 'effort', values: ['none', 'max'] }],
          selectableEfforts: ['none', 'max'],
          defaultEffort: 'max'
        }
      })
      const invocation = resolveReasoningInvocation({ selection: 'auto', model, profile: effortOnly })

      expect(encodeReasoningInvocation(invocation)).toEqual({ reasoning_effort: 'max' })
    })

    it('omits the mode when the model declares no default, letting the provider decide', () => {
      const invocation = resolveReasoningInvocation({
        selection: 'auto',
        model: withEfforts('low', 'high'),
        profile: effortOnly
      })

      expect(invocation).toMatchObject({ kind: 'omit', emissions: [] })
    })
  })

  // The projection lands on a canonical tier; the map's vendor translation must still apply to it.
  it('translates the projected tier through the same effortMap', () => {
    const invocation = resolveReasoningInvocation({
      selection: 'auto',
      model: withEfforts('xhigh'),
      profile: autoWire('medium', { xhigh: 'max' })
    })

    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningEffort: 'max' })
  })

  // A toggle-only model offers no tier to project onto, so the profile's value is all there is.
  it('keeps the profile tier when the model declares no efforts', () => {
    const toggleOnly = makeModel({
      reasoning: { controls: [{ kind: 'toggle' }], selectableEfforts: ['none', 'auto'] }
    })
    const invocation = resolveReasoningInvocation({ selection: 'auto', model: toggleOnly, profile: autoWire('medium') })

    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningEffort: 'medium' })
  })

  it.each(['low', 'high'] as const)('turns a toggle-only model on when %s effort is requested', (selection) => {
    const toggleOnly = makeModel({
      reasoning: { controls: [{ kind: 'toggle' }], selectableEfforts: ['none', 'auto'] }
    })
    const invocation = resolveReasoningInvocation({ selection, model: toggleOnly, profile: autoWire('medium') })

    expect(invocation.kind).toBe('auto')
    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningEffort: 'medium' })
  })

  // An explicit selection was already clamped to the model; its map entry is a vendor rename.
  it('leaves an explicitly selected effort untouched by the projection', () => {
    const invocation = resolveReasoningInvocation({
      selection: 'xhigh',
      model: withEfforts('low', 'xhigh'),
      profile: {
        effort: {
          operations: [{ target: 'reasoningEffort', value: { source: 'effort' } }],
          effortMap: { xhigh: 'max' }
        }
      }
    })

    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningEffort: 'max' })
  })
})

describe('OpenAI Responses reasoning summary', () => {
  const responsesWire = (providerId: string) =>
    readProviderRegistry(path.join(process.cwd(), 'packages/provider-registry/data/providers.json')).providers.find(
      (provider) => provider.id === providerId
    )?.endpointConfigs?.['openai-responses']?.reasoningFormat?.wire
  const openaiWire = responsesWire('openai')!
  const arkWire = responsesWire('doubao')
  const gpt5 = makeModel({
    reasoning: {
      controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
      selectableEfforts: ['low', 'medium', 'high']
    }
  })

  it('lets an explicit assistant selection override the default', () => {
    const invocation = resolveReasoningInvocation({
      selection: 'high',
      model: gpt5,
      profile: openaiWire,
      assistantSummary: 'detailed'
    })
    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningEffort: 'high', reasoningSummary: 'detailed' })
  })

  // Ark rejects the field outright (400 `unknown field "summary"`).
  it('never emits a summary for third-party Responses hosts', () => {
    const profile = arkWire ?? REASONING_FORMAT_PROFILES['openai-responses'].wire
    const invocation = resolveReasoningInvocation({
      selection: 'high',
      model: gpt5,
      profile,
      assistantSummary: 'detailed'
    })
    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningEffort: 'high' })
  })
})

describe('resolveReasoningInvocation logging', () => {
  beforeEach(() => {
    mockMainLoggerService.info.mockClear()
  })

  // `resolveReasoningInvocation` runs for every message. 'default' means the user asked for
  // nothing, and it reaches the omit paths on ordinary traffic: any non-reasoning model, plus
  // every wire profile without a `default` mode — 13 of the 17 shipped ones.
  it('says nothing when the user made no reasoning selection', () => {
    resolveReasoningInvocation({
      selection: 'default',
      model: makeModel({ reasoning: undefined }),
      profile: budgetProfile,
      maxTokens: 8192
    })

    expect(mockMainLoggerService.info).not.toHaveBeenCalled()
  })

  it('records a selection the user made that could not be honoured', () => {
    resolveReasoningInvocation({ selection: 'high', model, profile: budgetProfile, maxTokens: 256 })

    expect(mockMainLoggerService.info).toHaveBeenCalledOnce()
    expect(mockMainLoggerService.info.mock.calls[0][0]).toContain("Reasoning 'high' not sent")
  })
})

// Prevent catalog defaults from opting requests in, while honoring saved user choices.
describe('per-model user reasoning default on the Gemini wire', () => {
  const profile = REASONING_FORMAT_PROFILES.gemini.wire
  const carbon = makeModel({
    id: 'google::gemini-4-carbon',
    reasoning: {
      controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
      selectableEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium'
    }
  })
  const encode = (model: typeof carbon, selection: 'default' | 'high' | 'low' | 'none') =>
    encodeReasoningInvocation(resolveReasoningInvocation({ model, selection, profile }))
  it('C1: leaves catalog-only defaults and absent defaults omitted', () => {
    expect(encode(carbon, 'default')).toEqual({})
    expect(encode({ ...carbon, id: 'google::gemini-4-argon' }, 'default')).toEqual({})
    expect(encode({ ...carbon, reasoning: { ...carbon.reasoning!, defaultEffort: undefined } }, 'default')).toEqual({})
  })
  it('C2: emits the saved user default just like an explicit tier', () => {
    const saved = {
      ...carbon,
      userDefaultReasoningEffort: 'high' as const,
      reasoning: { ...carbon.reasoning!, defaultEffort: 'high' as const }
    }
    expect(encode(saved, 'default')).toEqual({ thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } })
    expect(encode(saved, 'default')).toEqual(encode(carbon, 'high'))
  })
  it('C3: gives an explicit composer tier precedence', () => {
    expect(encode({ ...carbon, userDefaultReasoningEffort: 'high' }, 'low')).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'low' }
    })
  })
  it('C4: preserves off, unsupported models, and disabled wires', () => {
    expect(encode({ ...carbon, userDefaultReasoningEffort: 'high' }, 'none')).toEqual({})
    expect(
      encode(
        {
          ...carbon,
          userDefaultReasoningEffort: 'high',
          reasoning: { ...carbon.reasoning!, selectableEfforts: ['none', 'low', 'medium', 'high'] }
        },
        'none'
      )
    ).toEqual({ thinkingConfig: { includeThoughts: false, thinkingLevel: 'minimal' } })
    const unsupported = makeModel({ reasoning: undefined, userDefaultReasoningEffort: 'high' })
    expect(encode(unsupported, 'default')).toEqual({})
    expect(encode(unsupported, 'none')).toEqual({})
    expect(
      encodeReasoningInvocation(
        resolveReasoningInvocation({
          model: { ...carbon, userDefaultReasoningEffort: 'high' },
          selection: 'default',
          profile: { disabled: true }
        })
      )
    ).toEqual({})
  })
})

describe('adaptive always-on and between-tools default mode', () => {
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
  const alwaysOnWire = REASONING_FORMAT_PROFILES.anthropic.alwaysOnWire!
  const betweenToolsWire = REASONING_FORMAT_PROFILES.anthropic.betweenToolsWire!

  const makeAdaptiveModel = (
    id: `${string}::${string}`,
    defaultEffort?: ReasoningEffort,
    userDefaultReasoningEffort?: ReasoningEffort
  ) =>
    makeModel({
      id,
      ...(userDefaultReasoningEffort !== undefined ? { userDefaultReasoningEffort } : {}),
      reasoning: {
        controls: [{ kind: 'effort', values: [...efforts], ...(defaultEffort ? { default: defaultEffort } : {}) }],
        selectableEfforts: [...efforts],
        ...(defaultEffort ? { defaultEffort } : {})
      }
    })

  it.each([
    ['alwaysOnWire', alwaysOnWire, 'claude-fable-5-2', 'high'],
    ['alwaysOnWire', alwaysOnWire, 'claude-opus-5-5', 'medium'],
    ['betweenToolsWire', betweenToolsWire, 'claude-sonnet-5-5', 'high']
  ] as const)(
    'emits adaptive thinking with declared defaultEffort on %s for %s',
    (_name, profile, id, defaultEffort) => {
      const invocation = resolveReasoningInvocation({
        selection: 'default',
        model: makeAdaptiveModel(`anthropic::${id}`, defaultEffort),
        profile
      })
      expect(invocation.effort).toBe(defaultEffort)
      expect(encodeReasoningInvocation(invocation)).toEqual({
        thinking: { type: 'adaptive', display: 'summarized' },
        effort: defaultEffort
      })
    }
  )

  it.each([
    ['alwaysOnWire', alwaysOnWire],
    ['betweenToolsWire', betweenToolsWire]
  ] as const)('omits the entire default mode on %s when the model declares no defaultEffort', (_name, profile) => {
    const invocation = resolveReasoningInvocation({
      selection: 'default',
      model: makeAdaptiveModel('anthropic::claude-fable-5-2-fast'),
      profile
    })
    expect(invocation).toEqual({ kind: 'omit', selection: 'default', emissions: [] })
    expect(encodeReasoningInvocation(invocation)).toEqual({})
  })

  it.each(['low', 'high', 'max'] as const)('keeps explicit %s selection ahead of defaultEffort', (selection) => {
    const invocation = resolveReasoningInvocation({
      selection,
      model: makeAdaptiveModel('anthropic::claude-fable-5-2', 'high'),
      profile: alwaysOnWire
    })
    expect(encodeReasoningInvocation(invocation)).toEqual({
      thinking: { type: 'adaptive', display: 'summarized' },
      effort: selection
    })
  })

  it('honors saved userDefaultReasoningEffort over catalog defaultEffort', () => {
    const invocation = resolveReasoningInvocation({
      selection: 'default',
      model: makeAdaptiveModel('anthropic::claude-fable-5-2', 'high', 'low'),
      profile: alwaysOnWire
    })
    expect(encodeReasoningInvocation(invocation)).toEqual({
      thinking: { type: 'adaptive', display: 'summarized' },
      effort: 'low'
    })
  })

  it.each([
    ['anthropic.wire', REASONING_FORMAT_PROFILES.anthropic.wire],
    ['anthropic.budgetWire', REASONING_FORMAT_PROFILES.anthropic.budgetWire!],
    ['gemini.wire', REASONING_FORMAT_PROFILES.gemini.wire]
  ] as const)(
    'keeps %s omitted at default selection even when defaultEffort is declared (#24476)',
    (_name, profile) => {
      const invocation = resolveReasoningInvocation({
        selection: 'default',
        model: makeAdaptiveModel('provider::model', 'high'),
        profile
      })
      expect(invocation).toEqual({ kind: 'omit', selection: 'default', emissions: [] })
      expect(encodeReasoningInvocation(invocation)).toEqual({})
    }
  )

  it('keeps invocation.effort undefined for default modes without an effort operation', () => {
    const invocation = resolveReasoningInvocation({
      selection: 'default',
      model: makeAdaptiveModel('openai::gpt-5', 'high'),
      profile: openaiResponsesSummaryWire
    })
    expect(invocation.effort).toBeUndefined()
    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningSummary: 'auto' })
  })
})
