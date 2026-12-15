import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { getCoHostedSiblingEndpoints, normalizePresetBaseUrlForComparison } from '@shared/utils/provider'

describe('co-hosted sibling detection (#27221)', () => {
  const CHAT = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  const RESPONSES = ENDPOINT_TYPE.OPENAI_RESPONSES
  const ANTHROPIC = ENDPOINT_TYPE.ANTHROPIC_MESSAGES

  it('groups siblings sharing the preset primary host', () => {
    const preset = {
      [CHAT]: { baseUrl: 'https://preset.example/compatible-mode/v1/' },
      [RESPONSES]: { baseUrl: 'https://preset.example/compatible-mode/v1/' },
      [ANTHROPIC]: { baseUrl: 'https://preset.example/apps/anthropic' }
    }
    expect([...getCoHostedSiblingEndpoints(preset, CHAT)]).toEqual([RESPONSES])
  })

  it('treats trailing-slash variants as co-hosted', () => {
    const preset = {
      [CHAT]: { baseUrl: 'https://preset.example/v1/' },
      [RESPONSES]: { baseUrl: 'https://preset.example/v1' }
    }
    expect([...getCoHostedSiblingEndpoints(preset, CHAT)]).toEqual([RESPONSES])
    expect(normalizePresetBaseUrlForComparison('https://preset.example/v1/')).toBe(
      normalizePresetBaseUrlForComparison('https://preset.example/v1')
    )
  })

  it('returns empty when the primary has no preset host or preset is absent', () => {
    expect([...getCoHostedSiblingEndpoints(null, CHAT)]).toEqual([])
    expect([...getCoHostedSiblingEndpoints({ [CHAT]: {} }, CHAT)]).toEqual([])
    expect([...getCoHostedSiblingEndpoints({ [CHAT]: { baseUrl: 'https://a.example' } }, null)]).toEqual([])
  })
})
