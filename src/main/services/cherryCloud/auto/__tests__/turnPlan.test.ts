import { describe, expect, it } from 'vitest'

import type { CherryCloudAutoCandidate, CherryCloudAutoPolicy } from '@shared/ipc/schemas/cherryCloud'

import { type AutoModelSpec, type AutoTurnNeeds, buildAutoTurnPlan, nextAutoChoice } from '../turnPlan'

const candidate = (modelId: string, extra: Partial<CherryCloudAutoCandidate> = {}): CherryCloudAutoCandidate => ({
  modelId,
  displayName: modelId,
  endpointType: 'openai-chat-completions',
  health: 'healthy',
  isFree: false,
  capabilities: ['function-call'],
  contextWindow: 64_000,
  maxOutputTokens: 4_096,
  minContextTokens: null,
  maxContextTokens: null,
  requiredCapabilities: [],
  whenReasoning: null,
  ...extra
})

const policy = (extra: Partial<CherryCloudAutoPolicy> = {}): CherryCloudAutoPolicy => ({
  version: 'plan/p1/4',
  policyHash: '36e4fbf5f848abe2',
  autoModel: {
    displayName: 'Auto',
    description: null,
    isDefault: true,
    isFree: false,
    capabilities: ['function-call', 'reasoning'],
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    availableFeatures: ['chat']
  },
  defaultProfile: 'chat',
  stickiness: { mode: 'upgrade_only', resetOnRevisionChange: false },
  fallback: { maxAttempts: 3, retryOnErrors: ['timeout', 'upstream_unavailable'] },
  profiles: {
    chat: {
      candidates: [
        candidate('flash-chat'),
        candidate('reason-chat', {
          endpointType: 'anthropic-messages',
          capabilities: ['function-call', 'reasoning', 'image-recognition'],
          contextWindow: 128_000,
          maxOutputTokens: 8_192,
          whenReasoning: 'required'
        })
      ],
      fallbackModelIds: ['flash-chat', 'reserve-chat']
    }
  },
  ...extra
})

const needs = (extra: Partial<AutoTurnNeeds> = {}): AutoTurnNeeds => ({
  profile: 'chat',
  sendsImages: false,
  sendsFiles: false,
  usesTools: false,
  reasoning: null,
  inputTokens: 1_000,
  maxOutputTokens: undefined,
  ...extra
})

const reserve: AutoModelSpec = {
  modelId: 'reserve-chat',
  endpointType: 'openai-chat-completions',
  capabilities: ['function-call', 'image-recognition'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384
}

const options = (extra: Partial<Parameters<typeof buildAutoTurnPlan>[2]> = {}) => ({
  supportsEndpoint: () => true,
  isCallable: () => true,
  resolveFallback: (modelId: string) => (modelId === reserve.modelId ? reserve : null),
  previousChoice: null,
  ...extra
})

describe('buildAutoTurnPlan', () => {
  // Protocol: strict rule matches first, then the remaining callable candidates, then resolvable fallbacks.
  it('orders strict rule matches, then relaxed candidates, then fallback models', () => {
    const chat = policy().profiles.chat!
    const ruled = policy({
      profiles: {
        chat: {
          ...chat,
          candidates: [
            { ...chat.candidates[0], maxContextTokens: 500 },
            { ...chat.candidates[1], whenReasoning: 'preferred' }
          ]
        }
      }
    })

    expect(buildAutoTurnPlan(ruled, needs({ reasoning: 'preferred' }), options()).attempts).toEqual([
      'reason-chat',
      'flash-chat',
      'reserve-chat'
    ])
  })

  it('offers only reasoning models when the user requires thinking', () => {
    expect(buildAutoTurnPlan(policy(), needs({ reasoning: 'required' }), options()).attempts).toEqual(['reason-chat'])
  })

  it('keeps a rule-mismatched candidate as a later attempt', () => {
    const plan = buildAutoTurnPlan(policy(), needs(), options())

    expect(plan.attempts).toEqual(['flash-chat', 'reason-chat', 'reserve-chat'])
  })

  it.each([
    ['an image the candidate cannot read', needs({ sendsImages: true }), ['reason-chat', 'reserve-chat']],
    ['more output than the candidate allows', needs({ maxOutputTokens: 8_192 }), ['reason-chat', 'reserve-chat']],
    [
      'input plus output beyond its context window',
      needs({ inputTokens: 62_000, maxOutputTokens: 4_000 }),
      ['reason-chat', 'reserve-chat']
    ],
    ['more output than every candidate allows', needs({ maxOutputTokens: 10_000 }), ['reserve-chat']]
  ])('skips every model that cannot serve %s, fallbacks included', (_label, turn, attempts) => {
    expect(buildAutoTurnPlan(policy(), turn, options()).attempts).toEqual(attempts)
  })

  it('skips models on endpoints the client cannot speak or the account cannot call', () => {
    const plan = buildAutoTurnPlan(
      policy(),
      needs(),
      options({
        supportsEndpoint: (type) => type !== 'anthropic-messages',
        isCallable: (modelId) => modelId !== 'reserve-chat'
      })
    )

    expect(plan.attempts).toEqual(['flash-chat'])
  })

  it('caps the attempts at max_attempts', () => {
    const plan = buildAutoTurnPlan(policy({ fallback: { maxAttempts: 2, retryOnErrors: [] } }), needs(), options())

    expect(plan.attempts).toEqual(['flash-chat', 'reason-chat'])
  })

  it('routes the quick assistant to chat and a missing profile to the default profile', () => {
    const routed = policy({
      defaultProfile: 'agent',
      profiles: { ...policy().profiles, agent: { candidates: [candidate('agent-model')], fallbackModelIds: [] } }
    })

    expect(buildAutoTurnPlan(routed, needs({ profile: 'quick' }), options()).attempts[0]).toBe('flash-chat')
    expect(buildAutoTurnPlan(routed, needs({ profile: 'translate' }), options()).attempts[0]).toBe('agent-model')
  })

  it('prefers the conversation model while the policy keeps it eligible', () => {
    const previousChoice = { modelId: 'reserve-chat', version: 'plan/p1/4' }

    expect(buildAutoTurnPlan(policy(), needs(), options({ previousChoice })).attempts).toEqual([
      'reserve-chat',
      'flash-chat',
      'reason-chat'
    ])
  })

  it('upgrades away from a conversation model that no longer meets the turn', () => {
    const plan = buildAutoTurnPlan(
      policy(),
      needs({ sendsImages: true }),
      options({ previousChoice: { modelId: 'flash-chat', version: 'plan/p1/4' } })
    )

    expect(plan).toMatchObject({ attempts: ['reason-chat', 'reserve-chat'], stickyModelId: null })
  })

  it.each([
    ['none', false, 'plan/p1/4'],
    ['upgrade_only', true, 'plan/p1/3']
  ] as const)('ignores the conversation model with %s stickiness or a reset revision', (mode, reset, version) => {
    const plan = buildAutoTurnPlan(
      policy({ stickiness: { mode, resetOnRevisionChange: reset } }),
      needs(),
      options({ previousChoice: { modelId: 'reserve-chat', version } })
    )

    expect(plan).toMatchObject({ attempts: ['flash-chat', 'reason-chat', 'reserve-chat'], stickyModelId: null })
  })
})

describe('nextAutoChoice', () => {
  const sticky = { attempts: ['reserve-chat', 'flash-chat'], version: 'plan/p1/4', stickyModelId: 'reserve-chat' }
  const fresh = { attempts: ['flash-chat'], version: 'plan/p1/4', stickyModelId: null }

  // Protocol `commitAutoChoice`: upgrade_only keeps the sticky model after a temporary fallback.
  it('keeps the sticky model under upgrade_only after a fallback answered', () => {
    expect(nextAutoChoice(policy(), sticky, 'flash-chat')).toEqual({ modelId: 'reserve-chat', version: 'plan/p1/4' })
  })

  it('remembers the answering model without a sticky model or under conversation stickiness', () => {
    const conversation = policy({ stickiness: { mode: 'conversation', resetOnRevisionChange: false } })

    expect(nextAutoChoice(policy(), fresh, 'flash-chat')).toEqual({ modelId: 'flash-chat', version: 'plan/p1/4' })
    expect(nextAutoChoice(conversation, sticky, 'flash-chat')).toEqual({ modelId: 'flash-chat', version: 'plan/p1/4' })
  })

  it('remembers nothing without stickiness', () => {
    const none = policy({ stickiness: { mode: 'none', resetOnRevisionChange: false } })

    expect(nextAutoChoice(none, fresh, 'flash-chat')).toBeNull()
  })
})
