import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it } from 'vitest'

import { adoptCloudDefaultModel } from '../defaultModelAdoption'

const AUTO = 'cherryai-subscription::auto'
const read = () => ({
  chat: MockMainPreferenceServiceUtils.getPreferenceValue('chat.default_model_id'),
  quickAssistant: MockMainPreferenceServiceUtils.getPreferenceValue('feature.quick_assistant.model_id'),
  translate: MockMainPreferenceServiceUtils.getPreferenceValue('feature.translate.model_id')
})

describe('adoptCloudDefaultModel', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('moves Cherry-provided defaults to the catalog default and keeps other providers', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'chat.default_model_id': 'cherryai::qwen',
      'feature.quick_assistant.model_id': 'cherryai-subscription::glm-flash',
      'feature.translate.model_id': 'openai::gpt-4o'
    })

    await expect(adoptCloudDefaultModel(AUTO)).resolves.toEqual([
      'chat.default_model_id',
      'feature.quick_assistant.model_id'
    ])
    expect(read()).toEqual({ chat: AUTO, quickAssistant: AUTO, translate: 'openai::gpt-4o' })
  })

  it('fills unset chat and translate defaults and keeps an unset quick assistant model following chat', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'chat.default_model_id': null,
      'feature.quick_assistant.model_id': null,
      'feature.translate.model_id': null
    })

    await expect(adoptCloudDefaultModel(AUTO)).resolves.toEqual(['chat.default_model_id', 'feature.translate.model_id'])
    expect(read()).toEqual({ chat: AUTO, quickAssistant: null, translate: AUTO })
  })

  it('keeps a choice saved before the adoption runs, even if it replaced an unset default', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'chat.default_model_id': AUTO,
      'feature.quick_assistant.model_id': null,
      'feature.translate.model_id': null
    })
    // The user's Translate choice reaches main before the activation request does.
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4o')

    await expect(adoptCloudDefaultModel(AUTO)).resolves.toEqual([])
    expect(read().translate).toBe('openai::gpt-4o')
  })
  it('reports only the changed translation default when chat already uses the catalog model', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'chat.default_model_id': AUTO,
      'feature.quick_assistant.model_id': null,
      'feature.translate.model_id': 'cherryai::qwen'
    })

    await expect(adoptCloudDefaultModel(AUTO)).resolves.toEqual(['feature.translate.model_id'])
    expect(read()).toEqual({ chat: AUTO, quickAssistant: null, translate: AUTO })
  })
})
