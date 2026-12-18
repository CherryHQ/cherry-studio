import { describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/pages/personalAssistant/PersonalAssistantPage', () => ({ default: () => null }))

import { Route } from '../personal-assistant'

describe('Personal Assistant entry', () => {
  const validateSearch = Route.options.validateSearch as (search: Record<string, unknown>) => { workRef?: string }

  it('selects only the requested card from search without carrying ordinary Work routing fields', () => {
    expect(validateSearch({ workRef: 'public/card', sessionId: 'worker-session', intent: 'feedback' })).toEqual({
      workRef: 'public/card'
    })
    expect(validateSearch({ workRef: ['public/card', 'another-card'] })).toEqual({})
    expect(validateSearch({ workRef: '  ' })).toEqual({})
  })
})
