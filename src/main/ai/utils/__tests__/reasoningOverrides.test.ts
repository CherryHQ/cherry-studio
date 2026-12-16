import path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { providerRegistryService, projectRuntimeReasoning } from '@main/data/services/ProviderRegistryService'
import { normalizeGatewayReasoning } from '@main/features/apiGateway/utils/reasoning'
import { resolveReasoningEffortForModel } from '@shared/ai/reasoning'
import type { Model } from '@shared/data/types/model'
import type { ReasoningEndpoint } from '@shared/data/types/reasoningOverrides'

import { makeModel, makeProvider } from '../../__tests__/fixtures'
import { assertReasoningParameters } from '../reasoningParameters'
import { previewModelReasoning } from '../reasoningPreview'
import { encodeReasoningInvocation, resolveReasoningInvocation } from '../reasoningSerializers'

beforeEach(() => {
  vi.mocked(application.getPath).mockImplementation((key, filename) =>
    path.join(
      process.cwd(),
      key === 'feature.provider_registry.data' ? 'packages/provider-registry/data' : '.context/missing-registry',
      filename ?? ''
    )
  )
  providerRegistryService.clearCache()
})
const model = (values: Partial<Model> = {}) =>
  makeModel({
    apiModelId: 'gpt-6.1-sol',
    capabilities: ['reasoning'],
    maxOutputTokens: 32768,
    reasoning: {
      controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
      selectableEfforts: ['low', 'medium', 'high', 'xhigh', 'max']
    },
    ...values
  })
function resolve(value: Model, endpoint: ReasoningEndpoint = 'openai-chat-completions') {
  const provider = makeProvider({ id: 'relay', defaultChatEndpoint: endpoint })
  const profile = providerRegistryService.resolveReasoningProfile(provider, value, endpoint)
  return {
    provider,
    profile,
    model: {
      ...value,
      reasoning: profile.support ? projectRuntimeReasoning(profile.support, profile.wire, profile.overrides) : undefined
    }
  }
}

describe('effective reasoning overrides', () => {
  it('preserves max by default, limits it only in the configured endpoint, and maps before exact membership', () => {
    const original = model({
      reasoningOverrides: {
        model: { levels: ['low', 'high', 'max'] },
        endpoints: {
          'openai-chat-completions': { levels: ['low', 'medium', 'high', 'xhigh'], effortMap: { low: 'high' } }
        }
      }
    })
    const chat = resolve(original)
    expect(resolveReasoningEffortForModel(chat.model, 'max')).toBe('xhigh')
    expect(resolveReasoningEffortForModel(chat.model, 'low')).toBe('high')
    const responses = resolve(original, 'openai-responses')
    expect(resolveReasoningEffortForModel(responses.model, 'medium')).toBe('high')
    expect(resolveReasoningEffortForModel(responses.model, 'max')).toBe('max')
    expect(resolve(model()).model.reasoning?.selectableEfforts).toContain('max')
    expect(original.reasoning?.selectableEfforts).toContain('max')
  })
  it('does not turn unavailable modes or a concrete tier into Off or Auto', () => {
    const configured = resolve(
      model({ reasoningOverrides: { model: { levels: ['high'], offEnabled: false, auto: { mode: 'disabled' } } } })
    )
    for (const selection of ['none', 'auto', 'default'] as const)
      expect(resolveReasoningEffortForModel(configured.model, selection)).toBe('default')
    const toggle = resolve(
      model({
        reasoningOverrides: {
          endpoints: {
            'openai-chat-completions': {
              shape: { type: 'chat-template', flag: 'thinking' },
              levels: [],
              auto: { mode: 'profile' }
            }
          }
        }
      })
    )
    expect(resolveReasoningEffortForModel(toggle.model, 'low')).toBe('default')
    expect(
      encodeReasoningInvocation(
        resolveReasoningInvocation({ model: toggle.model, profile: toggle.profile.wire, selection: 'auto' })
      )
    ).toEqual({ chat_template_kwargs: { thinking: true } })
  })
  it('retains native always-on and between-tools modes when overriding only levels', () => {
    const resolved = resolve(
      model({ apiModelId: 'claude-opus-5-5', reasoningOverrides: { model: { levels: ['high'] } } }),
      'anthropic-messages'
    )
    const baseline = resolve(model({ apiModelId: 'claude-opus-5-5' }), 'anthropic-messages')
    expect(resolved.profile.wire.default).toEqual(baseline.profile.wire.default)
    expect(resolved.profile.wire.off).toEqual(baseline.profile.wire.off)
  })
  it('rejects inherited incompatible fields instead of partially applying an endpoint shape', () => {
    expect(() =>
      resolve(
        model({
          reasoningOverrides: {
            model: { budget: { min: 1024, max: 8192 } },
            endpoints: { 'openai-chat-completions': { shape: { type: 'flat-effort' } } }
          }
        })
      )
    ).toThrow()
    expect(() =>
      resolve(model({ reasoningOverrides: { model: { levels: ['low'], effortMap: { max: 'high' } } } }))
    ).toThrow('Target is not an allowed tier')
  })
  it('preserves numeric gateway budgets and rejects an impossible final interval', () => {
    for (const endpoint of ['anthropic-messages', 'google-generate-content'] as const) {
      const value = resolve(
        model({
          apiModelId: 'budget-model',
          reasoningOverrides: {
            endpoints: {
              [endpoint]: { shape: { type: 'budget' }, budget: { min: 1024, max: 16384 }, levels: ['low', 'high'] }
            }
          }
        }),
        endpoint
      )
      const inbound = normalizeGatewayReasoning('anthropic', { thinking: { type: 'enabled', budget_tokens: 4097 } })
      expect(inbound).toEqual({ kind: 'budget', tokens: 4097 })
      if (inbound?.kind !== 'budget') throw new Error('Expected numeric budget')
      const invocation = resolveReasoningInvocation({
        model: value.model,
        profile: value.profile.wire,
        selection: 'auto',
        budgetTokens: inbound.tokens,
        maxTokens: 8192
      })
      expect(invocation.budgetTokens).toBe(4097)
      if (endpoint === 'anthropic-messages')
        expect(() =>
          resolveReasoningInvocation({
            model: value.model,
            profile: value.profile.wire,
            selection: 'high',
            maxTokens: 1024
          })
        ).toThrow('cannot fit')
    }
  })
  it('suppresses parameters when disabled and catches conflicting aliases without blocking unrelated parameters', () => {
    const value = resolve(model({ reasoningOverrides: { model: { levels: ['low', 'high'] } } }))
    const invocation = resolveReasoningInvocation({
      model: value.model,
      profile: value.profile.wire,
      selection: 'high'
    })
    expect(() =>
      assertReasoningParameters(
        { reasoning_effort: 'high', extra_body: { user: 'keep' }, chat_template_kwargs: { custom: true } },
        invocation,
        'customParameters'
      )
    ).not.toThrow()
    expect(() =>
      assertReasoningParameters({ reasoning_effort: 'low', reasoningEffort: 'high' }, invocation, 'customParameters')
    ).toThrow('customParameters: effort')
    const disabled = resolve(model({ reasoningOverrides: { model: { sendParameters: false } } }))
    const omitted = resolveReasoningInvocation({
      model: disabled.model,
      profile: disabled.profile.wire,
      selection: 'max'
    })
    expect(encodeReasoningInvocation(omitted)).toEqual({})
    expect(() => assertReasoningParameters({ reasoning: { effort: 'max' } }, omitted, 'callOverrides')).toThrow(
      'callOverrides'
    )
  })
  it('applies userDefaultReasoningEffort when selection is default under active overrides', () => {
    const resolved = resolve(
      model({
        userDefaultReasoningEffort: 'max',
        reasoningOverrides: {
          model: { levels: ['low', 'medium', 'high', 'xhigh'], effortMap: { max: 'xhigh' } }
        }
      })
    )
    const invocation = resolveReasoningInvocation({
      model: resolved.model,
      profile: resolved.profile.wire,
      selection: 'default'
    })
    expect(invocation.selection).toBe('xhigh')
    expect(encodeReasoningInvocation(invocation)).toEqual({ reasoningEffort: 'xhigh' })
  })

  it('previews a draft using current data without persisting its max ceiling', () => {
    const original = model()
    const preview = previewModelReasoning(makeProvider({ id: 'relay' }), original, 'openai-responses', 'max', {
      model: { levels: ['low', 'medium', 'high', 'xhigh'] }
    })
    expect(preview.effective).toBe('xhigh')
    expect(JSON.parse(preview.fragment)).toEqual({ reasoning: { effort: 'xhigh' } })
    expect(preview.sources.levels).toBe('model')
    expect(original.reasoningOverrides).toBeUndefined()
  })
})
