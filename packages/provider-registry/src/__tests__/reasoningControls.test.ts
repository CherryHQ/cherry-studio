import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { inferReasoningControls } from '../patterns/reasoning-heuristics'
import { REASONING_EFFORT, REASONING_EFFORT_ORDER } from '../schemas/enums'
import type { ReasoningControl } from '../schemas/model'
import { ReasoningSupportSchema } from '../schemas/model'
import { deriveLegacyReasoningFields } from '../utils/reasoningControls'

describe('REASONING_EFFORT_ORDER', () => {
  it('is a permutation of REASONING_EFFORT (exhaustiveness lock)', () => {
    expect([...REASONING_EFFORT_ORDER].sort()).toEqual(Object.values(REASONING_EFFORT).sort())
  })
})

describe('deriveLegacyReasoningFields', () => {
  it('derives the vocabulary from an effort control', () => {
    expect(deriveLegacyReasoningFields([{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }])).toEqual({
      supportedEfforts: ['low', 'medium', 'high', 'max'],
      thinkingTokenLimits: undefined,
      defaultEffort: undefined
    })
  })

  it('derives token limits from a budget control', () => {
    expect(deriveLegacyReasoningFields([{ kind: 'budget', min: 1024, max: 64_000, default: 8192 }])).toEqual({
      supportedEfforts: undefined,
      thinkingTokenLimits: { min: 1024, max: 64_000, default: 8192 },
      defaultEffort: undefined
    })
  })

  it("maps a bare toggle to ['none', 'auto'] (the models.dev ingest rule)", () => {
    expect(deriveLegacyReasoningFields([{ kind: 'toggle' }])).toEqual({
      supportedEfforts: ['none', 'auto'],
      thinkingTokenLimits: undefined,
      defaultEffort: undefined
    })
  })

  it("a toggle next to an effort control appends 'none' (never index 0 — the legacy coercion fallback)", () => {
    expect(
      deriveLegacyReasoningFields([{ kind: 'effort', values: ['low', 'high'], default: 'low' }, { kind: 'toggle' }])
    ).toEqual({
      supportedEfforts: ['low', 'high', 'none'],
      thinkingTokenLimits: undefined,
      defaultEffort: 'low'
    })
  })

  it('combines effort + budget controls independently', () => {
    expect(
      deriveLegacyReasoningFields([
        { kind: 'effort', values: ['none', 'auto'] },
        { kind: 'budget', min: 0, max: 81_920 }
      ])
    ).toEqual({
      supportedEfforts: ['none', 'auto'],
      thinkingTokenLimits: { min: 0, max: 81_920 },
      defaultEffort: undefined
    })
  })
})

describe('inferReasoningControls (ingest-time heuristics)', () => {
  it.each(['alibaba/qwen3.8-flash-next', 'qwen3-8-flash-next'])('infers selectable effort tiers for %s', (id) => {
    expect(inferReasoningControls(id)).toContainEqual({ kind: 'effort', values: ['low', 'medium', 'xhigh'] })
  })

  it.each(['step-5-preview', 'stepfun/step-5-preview', 'STEP-5-PREVIEW', 'StepFun/StEp-5-PrEvIeW'])(
    'infers only the documented effort control for %s',
    (id) => {
      expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high'] }])
    }
  )

  it.each(['step-5', 'stepfun/step-5', 'STEP-5'])('infers five effort tiers for %s', (id) => {
    expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }])
  })

  // Membership alone does not imply an inferred effort vocabulary.
  it.each([
    'step-router-v1',
    'step-5-pro',
    'step-50',
    'other-step-5-preview',
    'step-5-preview-free',
    'step-5-preview-2603',
    'step-5-preview-non-reasoning',
    'step-3-5-flash',
    'step-3-7-flash'
  ])('does not infer effort for %s', (id) => {
    expect(inferReasoningControls(id)).toBeUndefined()
  })

  it.each([
    // [id, expected controls]
    ['swe-2-flash', [{ kind: 'effort', values: ['medium', 'high', 'max'] }]],
    ['swe-2.1-ultrafast', [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }]],
    ['recursive/flint-v1.0', [{ kind: 'effort', values: ['low', 'medium', 'high'] }]],
    ['beam', [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }]],
    ['sakana/fugu-ultra-v2', [{ kind: 'effort', values: ['high', 'xhigh', 'max'] }]],
    ['sakana/namazu', [{ kind: 'effort', values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] }]],
    ['gpt-5.1', [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }]],
    ['gpt-5.2-pro', [{ kind: 'effort', values: ['medium', 'high', 'xhigh'] }]],
    ['o3', [{ kind: 'effort', values: ['low', 'medium', 'high'] }]],
    ['claude-sonnet-4-5', [{ kind: 'budget', min: 1024, max: 64_000 }, { kind: 'toggle' }]],
    [
      'claude-opus-4-6',
      [
        { kind: 'effort', values: ['low', 'medium', 'high', 'max'] },
        { kind: 'budget', min: 1024, max: 128_000 },
        { kind: 'toggle' }
      ]
    ],
    ['grok-4.3', [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }]],
    ['grok-4.6', [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }]],
    ['grok-4.7', [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }]],
    ['grok-4-7', [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }]],
    ['grok-4.7-build-fast', [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }]],
    ['deepseek-v4', [{ kind: 'effort', values: ['none', 'low', 'high', 'max'] }]],
    ['deepseek-v3.1', [{ kind: 'toggle' }]],
    ['kimi-k3', [{ kind: 'effort', values: ['low', 'high', 'max'] }, { kind: 'toggle' }]],
    ['kimi-k3-fast', [{ kind: 'effort', values: ['low', 'high', 'max'] }]],
    ['kimi-code/k3.2-flash', [{ kind: 'effort', values: ['low', 'high', 'max'] }]],
    ['qwen3-32b', [{ kind: 'budget', min: 1024, max: 38_912 }, { kind: 'toggle' }]],
    // always-think SKU: budget only, no toggle
    ['qwen3-235b-a22b-thinking-2507', [{ kind: 'budget', min: 0, max: 81_920 }]],
    [
      'doubao-seed-1-6-250615',
      [
        { kind: 'effort', values: ['none', 'auto', 'high'] },
        { kind: 'budget', min: 0, max: 30_720 }
      ]
    ],
    [
      'doubao-seed-1-6-251015',
      [
        { kind: 'effort', values: ['minimal', 'low', 'medium', 'high'] },
        { kind: 'budget', min: 0, max: 30_720 }
      ]
    ],
    ['glm-4.6', [{ kind: 'toggle' }]],
    ['glm-5.3', [{ kind: 'effort', values: ['low', 'high', 'max'] }]],
    ['glm-5.4', [{ kind: 'effort', values: ['low', 'high', 'max'] }]],
    ['glm-5-4', [{ kind: 'effort', values: ['low', 'high', 'max'] }]],
    ['z-ai/glm-5.4', [{ kind: 'effort', values: ['low', 'high', 'max'] }]],
    ['glm-5.4-flash', [{ kind: 'effort', values: ['low', 'high', 'max'] }]],
    // MiMo V2.6 UltraSpeed documents the thinking switch; the V2.5 UltraSpeed SKU does not.
    ['mimo-v2.6-pro-ultraspeed', [{ kind: 'toggle' }]],
    ['mimo-v2-6-pro-ultraspeed', [{ kind: 'toggle' }]],
    // Xunfei MaaS (iflytek creator) ids — mirror the canonical family knobs.
    ['xopdeepseekv32', [{ kind: 'toggle' }]],
    ['xopdeepseekv4pro', [{ kind: 'effort', values: ['none', 'high', 'max'] }]],
    ['xopkimik26', [{ kind: 'toggle' }]],
    ['xopqwen35397b', [{ kind: 'budget', min: 0, max: 81920 }, { kind: 'toggle' }]],
    ['xopglmv47flash', [{ kind: 'toggle' }]],
    ['xopglm52', [{ kind: 'toggle' }]],
    ['xsparkx2', [{ kind: 'toggle' }]],
    ['xsparkx2flash', [{ kind: 'toggle' }]],
    ['spark-x2.5', [{ kind: 'toggle' }]],
    ['gemma4:31b', [{ kind: 'toggle' }]],
    ['gemma-4-31b-it', [{ kind: 'toggle' }]],
    ['mistral-large-4', [{ kind: 'effort', values: ['low', 'medium', 'high'] }]],
    ['mistral-large-4-0', [{ kind: 'effort', values: ['low', 'medium', 'high'] }]],
    ['mistral-large-4-0-8', [{ kind: 'effort', values: ['low', 'medium', 'high'] }]],
    ['mistralai/mistral-large-4-0', [{ kind: 'effort', values: ['low', 'medium', 'high'] }]],
    ['mistral-small-2603', [{ kind: 'effort', values: ['none', 'high'] }]],
    // provider-namespaced ids are normalized before matching
    ['deepseek/deepseek-v4', [{ kind: 'effort', values: ['none', 'low', 'high', 'max'] }]],
    // ── new-generation forward coverage (both canonical-hyphen and API-dot ids) ──
    ['gpt-5.6', [{ kind: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh'] }]],
    ['gpt-5-6', [{ kind: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh'] }]],
    ['claude-sonnet-5', [{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }, { kind: 'toggle' }]],
    ['claude-opus-4-8', [{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }, { kind: 'toggle' }]],
    ['claude-fable-5', [{ kind: 'effort', values: ['low', 'medium', 'high', 'max'] }]],
    [
      'doubao-seed-2.1',
      [
        { kind: 'effort', values: ['minimal', 'low', 'medium', 'high'] },
        { kind: 'budget', min: 0, max: 30_720 }
      ]
    ]
  ])('infers %s', (id, expected) => {
    expect(inferReasoningControls(id)).toEqual(expected)
  })

  it.each([
    'qwen3-8-flash:free',
    'qwen/qwen3-8-flash:free',
    'qwen3-8-flash(free)',
    'qwen3-8-flash:cloud',
    'kimi-k3:free'
  ])('ignores listing suffixes when inferring controls for %s', (id) => {
    const canonical = id.replace(/^.*\//, '').replace(/(?::free|\(free\)|:cloud)$/, '')
    expect(inferReasoningControls(canonical)).toBeDefined()
    expect(inferReasoningControls(id)).toEqual(inferReasoningControls(canonical))
  })

  it.each([
    'acme-reasoner-v1', // unknown family
    'deepseek-r1', // fixed reasoning — no knob
    'grok-4-fast', // the on/off knob is OpenRouter-only, not a model property
    'ling-3.0-flash', // the on/off wire is serving-provider specific
    'minimax-m2.1', // no documented knob
    'mimo-v2.5-pro-ultraspeed', // 2.5 UltraSpeed ships without the thinking switch
    'kimi-k3.1', // no audited provider wire for future K3 variants
    'kimi-k4', // no audited provider wire for future Kimi generations
    'xopdeepseekv2pro', // Xunfei MaaS pre-v3 deepseek — no knob
    'xopglmv42' // Xunfei MaaS glm-4.2 — below the 4.5+ toggle line
  ])('returns undefined for %s', (id) => {
    expect(inferReasoningControls(id)).toBeUndefined()
  })
})

describe('ReasoningSupportSchema control invariants', () => {
  it('rejects duplicate control kinds', () => {
    const r = ReasoningSupportSchema.safeParse({
      controls: [
        { kind: 'effort', values: ['low'] },
        { kind: 'effort', values: ['high'] }
      ]
    })
    expect(r.success).toBe(false)
  })

  it('rejects an effort default outside its values', () => {
    const r = ReasoningSupportSchema.safeParse({ controls: [{ kind: 'effort', values: ['low'], default: 'high' }] })
    expect(r.success).toBe(false)
  })

  it('rejects a budget default outside [min, max]', () => {
    const r = ReasoningSupportSchema.safeParse({ controls: [{ kind: 'budget', min: 100, max: 200, default: 300 }] })
    expect(r.success).toBe(false)
  })
})

describe('catalog invariant: controls ↔ derived legacy fields', () => {
  // Every shipped model that declares `controls` must carry EXACTLY the legacy
  // fields deriveLegacyReasoningFields produces — the generation normalization
  // pass guarantees it; this locks it against manual drift.
  const modelsPath = resolve(import.meta.dirname, '../../data/models.json')
  const { models } = JSON.parse(readFileSync(modelsPath, 'utf-8')) as {
    models: Array<{ id: string; reasoning?: { controls?: ReasoningControl[] } & Record<string, unknown> }>
  }

  it.each([
    ['step-3-5-flash', ['low', 'high']],
    ['step-3-7-flash', ['low', 'medium', 'high']]
  ])('preserves the bundled effort vocabulary for %s', (id, values) => {
    expect(
      models.find((model) => model.id === id)?.reasoning?.controls?.find((control) => control.kind === 'effort')
    ).toEqual({ kind: 'effort', values })
  })

  // Key-order-insensitive: generated catalog ordering is an implementation detail.
  const canonical = (v: unknown): string =>
    JSON.stringify(v, (_, val) =>
      val && typeof val === 'object' && !Array.isArray(val)
        ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b)))
        : val
    )

  it('holds for every model with a controls declaration', () => {
    const offenders: string[] = []
    for (const m of models) {
      const controls = m.reasoning?.controls
      if (!controls?.length) continue
      const derived = deriveLegacyReasoningFields(controls)
      for (const [key, value] of Object.entries(derived)) {
        const actual = m.reasoning?.[key]
        if (canonical(actual ?? null) !== canonical(value ?? null)) {
          offenders.push(`${m.id}: ${key} = ${JSON.stringify(actual)} ≠ derived ${JSON.stringify(value)}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
