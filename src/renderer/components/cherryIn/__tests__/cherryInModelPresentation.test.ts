import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Model } from '@shared/data/types/model'

import { getCherryInSelectorPresentation } from '../cherryInModelPresentation'

const readValidMock = vi.hoisted(() => vi.fn())

vi.mock('../cherryInAvailabilityCache', () => ({
  readValidCherryInAvailability: readValidMock,
  createCherryInModelFingerprint: vi.fn(() => 'fingerprint')
}))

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
  beforeEach(() => {
    readValidMock.mockReset()
    readValidMock.mockReturnValue(undefined)
  })

  it('ignores non-CherryIN models', () => {
    const model = { ...baseModel, id: 'openai::gpt', providerId: 'openai' } as unknown as Model
    expect(getCherryInSelectorPresentation(model, provider, t)).toBeUndefined()
  })

  it('keeps enabled CherryIN models selectable without a failed summary', () => {
    expect(getCherryInSelectorPresentation(baseModel, provider, t)).toBeUndefined()
  })

  it('keeps partially recovered CherryIN models selectable', () => {
    readValidMock.mockReturnValue({ kind: 'ok', checkedAt: Date.now(), fingerprint: 'fingerprint' })
    expect(getCherryInSelectorPresentation(baseModel, provider, t)).toBeUndefined()
  })

  it('disables deprecated CherryIN models with an evidence-backed reason', () => {
    const model = { ...baseModel, isDeprecated: true } as unknown as Model
    expect(getCherryInSelectorPresentation(model, provider, t)).toMatchObject({
      disabled: true,
      description: 'settings.models.check.unavailable.retired'
    })
  })

  it('disables completely failed CherryIN models instead of hiding them', () => {
    readValidMock.mockReturnValue({
      kind: 'failed',
      checkedAt: Date.now(),
      fingerprint: 'fingerprint',
      errorText: 'model has been retired',
      status: 404,
      providerErrorCategory: 'model'
    })
    expect(getCherryInSelectorPresentation(baseModel, provider, t)).toMatchObject({
      disabled: true,
      description: 'settings.models.check.unavailable.retired'
    })
  })
})
