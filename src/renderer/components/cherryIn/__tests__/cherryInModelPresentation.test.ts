import { describe, expect, it, vi } from 'vitest'

import type { Model } from '@shared/data/types/model'

import { getCherryInSelectorPresentation } from '../cherryInModelPresentation'

vi.mock('@data/CacheService', () => ({
  cacheService: { getCasual: vi.fn() }
}))

import { cacheService } from '@data/CacheService'

const t = ((key: string) => key) as unknown as Parameters<typeof getCherryInSelectorPresentation>[2]

const baseModel = {
  id: 'cherryin::stepfun-step-3-5-flash-free',
  providerId: 'cherryin',
  apiModelId: 'stepfun/step-3.5-flash:free',
  name: 'Step 3.5 Flash (Free)',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
} as unknown as Model

const provider = { id: 'cherryin' } as unknown as Parameters<typeof getCherryInSelectorPresentation>[1]

describe('getCherryInSelectorPresentation', () => {
  it('ignores non-CherryIN models', () => {
    const model = { ...baseModel, id: 'openai::gpt', providerId: 'openai' } as unknown as Model
    expect(getCherryInSelectorPresentation(model, provider, t)).toBeUndefined()
  })

  it('keeps enabled CherryIN models selectable without a failed check', () => {
    vi.mocked(cacheService.getCasual).mockReturnValue(undefined)
    expect(getCherryInSelectorPresentation(baseModel, provider, t)).toBeUndefined()
  })

  it('disables deprecated CherryIN models with an evidence-backed reason', () => {
    vi.mocked(cacheService.getCasual).mockReturnValue(undefined)
    const model = { ...baseModel, isDeprecated: true } as unknown as Model
    expect(getCherryInSelectorPresentation(model, provider, t)).toMatchObject({
      disabled: true,
      description: 'settings.models.check.unavailable.retired'
    })
  })

  it('disables failed CherryIN models instead of hiding them', () => {
    vi.mocked(cacheService.getCasual).mockReturnValue({ kind: 'failed', keyResults: [] })
    expect(getCherryInSelectorPresentation(baseModel, provider, t)).toMatchObject({ disabled: true })
  })
})
