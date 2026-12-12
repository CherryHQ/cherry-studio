import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { supportsMaskedEditing } from '../paintingMask'

function provider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'custom-relay',
    name: 'Custom Relay',
    apiKeys: [],
    authType: 'api-key',
    reportsActualCost: false,
    settings: {},
    isEnabled: true,
    ...overrides
  }
}

describe('supportsMaskedEditing', () => {
  it('accepts Nano Banana 3 in every id spelling while the provider is unresolved', () => {
    expect(supportsMaskedEditing('gemini-nano-banana-3')).toBe(true)
    expect(supportsMaskedEditing('google/gemini-nano-banana-3')).toBe(true)
    expect(supportsMaskedEditing('models/gemini-nano-banana-3-preview')).toBe(true)
  })

  it('rejects ids that do not name Nano Banana 3', () => {
    expect(supportsMaskedEditing('gemini-nano-banana-2')).toBe(false)
    expect(supportsMaskedEditing('gemini-2.5-flash-image')).toBe(false)
    expect(supportsMaskedEditing(undefined)).toBe(false)
  })

  it('keeps the direct Gemini path', () => {
    expect(
      supportsMaskedEditing(
        'gemini-nano-banana-3',
        provider({
          id: 'google',
          defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
          endpointConfigs: {
            [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
              baseUrl: 'https://generativelanguage.googleapis.com',
              adapterFamily: 'google'
            }
          }
        })
      )
    ).toBe(true)
  })

  it('hides the entry on the Vertex path, whose bundled SDK rejects every mask', () => {
    expect(
      supportsMaskedEditing(
        'gemini-nano-banana-3',
        provider({
          id: 'vertexai',
          defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
          endpointConfigs: {
            [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
              baseUrl: 'https://us-central1-aiplatform.googleapis.com',
              adapterFamily: 'google-vertex'
            }
          }
        })
      )
    ).toBe(false)
  })

  it('keeps OpenAI-compatible relays that forward the pair', () => {
    expect(
      supportsMaskedEditing(
        'gemini-nano-banana-3',
        provider({
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
              baseUrl: 'https://relay.example.com/v1',
              adapterFamily: 'openai-compatible'
            }
          }
        })
      )
    ).toBe(true)
  })

  it('reads the image endpoint family before the chat default', () => {
    expect(
      supportsMaskedEditing(
        'gemini-nano-banana-3',
        provider({
          defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
          endpointConfigs: {
            [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
              baseUrl: 'https://us-central1-aiplatform.googleapis.com',
              adapterFamily: 'google-vertex'
            },
            [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: {
              baseUrl: 'https://us-central1-aiplatform.googleapis.com',
              adapterFamily: 'openai'
            }
          }
        })
      )
    ).toBe(true)
  })
})
