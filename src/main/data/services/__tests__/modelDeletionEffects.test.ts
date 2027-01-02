import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it } from 'vitest'

import { getUserDefaultModelIds } from '../modelDeletionEffects'

describe('getUserDefaultModelIds', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('includes the conversation compression model so it cannot be deleted while in use', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.model_id', 'openai::gpt-4o')

    expect(getUserDefaultModelIds()).toContain('openai::gpt-4o')
  })

  it('ignores an empty compression model', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.model_id', '')

    expect(getUserDefaultModelIds().size).toBe(0)
  })
})
