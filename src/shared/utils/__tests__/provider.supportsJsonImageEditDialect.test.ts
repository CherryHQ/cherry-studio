import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { supportsJsonImageEditDialect } from '../provider'

const edit = ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
const generation = ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION
const base = { id: 'fixture-provider' }

describe('supportsJsonImageEditDialect', () => {
  it('supports custom providers with no explicit image-edit adapter (openai-compatible fallback)', () => {
    expect(supportsJsonImageEditDialect({ ...base, endpointConfigs: undefined })).toBe(true)
    expect(supportsJsonImageEditDialect({ ...base, endpointConfigs: {} })).toBe(true)
    expect(
      supportsJsonImageEditDialect({
        ...base,
        endpointConfigs: { [edit]: { baseUrl: 'https://relay.example.com/v1' } }
      })
    ).toBe(true)
  })

  it('supports the openai-compatible adapter', () => {
    expect(
      supportsJsonImageEditDialect({ ...base, endpointConfigs: { [edit]: { adapterFamily: 'openai-compatible' } } })
    ).toBe(true)
  })

  it('does not support adapters AiService never routes to the JSON model', () => {
    expect(supportsJsonImageEditDialect({ ...base, endpointConfigs: { [edit]: { adapterFamily: 'openai' } } })).toBe(
      false
    )
    expect(supportsJsonImageEditDialect({ ...base, endpointConfigs: { [edit]: { adapterFamily: 'newapi' } } })).toBe(
      false
    )
  })

  it('does not support always-job-transport presets, which return before the dialect is read', () => {
    const compatibleEdit = { [edit]: { adapterFamily: 'openai-compatible' as const } }
    expect(supportsJsonImageEditDialect({ ...base, presetProviderId: 'ppio', endpointConfigs: compatibleEdit })).toBe(
      false
    )
    expect(supportsJsonImageEditDialect({ id: 'comfyui', endpointConfigs: compatibleEdit })).toBe(false)
    expect(
      supportsJsonImageEditDialect({ id: 'user-copy-uuid', presetProviderId: 'dashscope', endpointConfigs: {} })
    ).toBe(false)
    expect(supportsJsonImageEditDialect({ ...base, presetProviderId: 'tokenhub', endpointConfigs: undefined })).toBe(
      false
    )
  })

  it('does not support silicon/doubao, whose image models resolve to their own extension provider', () => {
    const compatibleEdit = { [edit]: { adapterFamily: 'openai-compatible' as const } }
    expect(supportsJsonImageEditDialect({ id: 'silicon', endpointConfigs: compatibleEdit })).toBe(false)
    expect(
      supportsJsonImageEditDialect({ id: 'user-copy-uuid', presetProviderId: 'doubao', endpointConfigs: {} })
    ).toBe(false)
    expect(
      supportsJsonImageEditDialect({
        id: 'doubao',
        endpointConfigs: { [generation]: { adapterFamily: 'openai-compatible' as const } }
      })
    ).toBe(false)
  })

  it('keeps the per-model DMXAPI transport eligible at provider level', () => {
    expect(supportsJsonImageEditDialect({ ...base, presetProviderId: 'dmxapi', endpointConfigs: {} })).toBe(true)
  })

  it('falls back to the image-generation family when no edit family is declared', () => {
    expect(
      supportsJsonImageEditDialect({
        id: 'openrouter',
        endpointConfigs: { [generation]: { adapterFamily: 'openrouter' } }
      })
    ).toBe(false)
    expect(
      supportsJsonImageEditDialect({
        ...base,
        endpointConfigs: { [generation]: { adapterFamily: 'openai-compatible' } }
      })
    ).toBe(true)
  })

  it('does not support providers whose only endpoint is a native non-compatible family', () => {
    const google = ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    // Built-in Gemini declares only `google-generate-content` (`google` adapter):
    // image calls resolve to the native Google SDK, never the JSON model path.
    expect(
      supportsJsonImageEditDialect({
        id: 'gemini',
        defaultChatEndpoint: google,
        endpointConfigs: { [google]: { adapterFamily: 'google' } }
      })
    ).toBe(false)
    expect(
      supportsJsonImageEditDialect({
        id: 'gemini',
        defaultChatEndpoint: google,
        endpointConfigs: { [google]: { adapterFamily: 'openai-compatible' } }
      })
    ).toBe(true)
    // A family-less image endpoint config still falls back to compatible even
    // under a non-compatible chat default.
    expect(
      supportsJsonImageEditDialect({
        ...base,
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' },
          [edit]: { baseUrl: 'https://relay.example.com/v1' }
        }
      })
    ).toBe(true)
  })

  it('lets an explicit edit family win over the generation family', () => {
    expect(
      supportsJsonImageEditDialect({
        ...base,
        endpointConfigs: {
          [edit]: { adapterFamily: 'openai-compatible' },
          [generation]: { adapterFamily: 'openrouter' }
        }
      })
    ).toBe(true)
  })
})
