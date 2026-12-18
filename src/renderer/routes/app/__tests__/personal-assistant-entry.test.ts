import { describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/pages/personalAssistant/PersonalAssistantPage', () => ({ default: () => null }))

import type { readWorkReferenceSearch } from '@renderer/pages/personalAssistant/projectRouteSearch'

import { Route } from '../personal-assistant'

describe('Personal Assistant entry', () => {
  const validateSearch = Route.options.validateSearch as typeof readWorkReferenceSearch

  it('selects only the requested card from search without carrying ordinary Work routing fields', () => {
    expect(validateSearch({ workRef: 'public/card', sessionId: 'worker-session', intent: 'feedback' })).toEqual({
      workRef: 'public/card'
    })
  })

  it('distinguishes an unusable card from an independent conversation and discards routing fields', () => {
    expect(validateSearch({})).toEqual({})
    for (const workRef of [['public/card', 'another-card'], '  ']) {
      expect(validateSearch({ workRef, sessionId: 'internal' })).toEqual({ invalidWorkReference: true })
    }
  })
})
