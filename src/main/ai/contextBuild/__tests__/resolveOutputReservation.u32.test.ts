import { describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

const { mockGetAssistantById, mockGetProvider, mockResolveEndpoint } = vi.hoisted(() => ({
  mockGetAssistantById: vi.fn(),
  mockGetProvider: vi.fn(),
  mockResolveEndpoint: vi.fn()
}))

vi.mock('@data/services/AssistantService', () => ({ assistantDataService: { getById: mockGetAssistantById } }))
vi.mock('@main/data/services/ProviderService', () => ({ providerService: { getByProviderId: mockGetProvider } }))
vi.mock('../../provider/endpoint', () => ({ resolveEffectiveEndpoint: mockResolveEndpoint }))

const { resolveRequestedMaxOutputTokens } = await import('../resolveOutputReservation')
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import type { Model } from '@shared/data/types/model'

function makeModel(overrides: Partial<Model> = {}): Model {
  return { id: 'deepseek::deepseek-flash', providerId: 'deepseek', maxOutputTokens: 393216, ...overrides } as Model
}

function makeAssistant(settings: Record<string, unknown>) {
  return { id: 'a1', settings: { ...DEFAULT_ASSISTANT_SETTINGS, ...settings } } as never
}

describe('resolveRequestedMaxOutputTokens u32 clamp (#26372)', () => {
  it('clamps a huge per-request override to the model ceiling', () => {
    const assistant = makeAssistant({ enableMaxTokens: false })
    expect(
      resolveRequestedMaxOutputTokens(
        9999998385071,
        undefined,
        assistant,
        makeModel(),
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
    ).toBe(393216)
  })

  it('clamps a huge custom parameter to the model ceiling', () => {
    const assistant = makeAssistant({ enableMaxTokens: false })
    expect(
      resolveRequestedMaxOutputTokens(
        undefined,
        9999998385071,
        assistant,
        makeModel(),
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
    ).toBe(393216)
  })

  it('clamps a huge assistant limit to the model ceiling', () => {
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 9999998385071 })
    expect(
      resolveRequestedMaxOutputTokens(
        undefined,
        undefined,
        assistant,
        makeModel(),
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
    ).toBe(393216)
  })

  it('clamps to the u32 maximum when the model declares no ceiling', () => {
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: Number.MAX_SAFE_INTEGER })
    expect(
      resolveRequestedMaxOutputTokens(
        undefined,
        undefined,
        assistant,
        makeModel({ maxOutputTokens: undefined }),
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
    ).toBe(4294967295)
  })
})
