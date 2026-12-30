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

  const modelId = 'gemini-nano-banana-3'
  const vertex = ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
  const generation = ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION
  const edit = ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
  const chat = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  const vertexConfig = { baseUrl: 'https://us-central1-aiplatform.googleapis.com', adapterFamily: 'google-vertex' }
  const relay = { baseUrl: 'https://relay.example.com/v1', adapterFamily: 'openai-compatible' }
  const mixed = provider({
    defaultChatEndpoint: vertex,
    endpointConfigs: { [vertex]: vertexConfig, [generation]: relay, [chat]: relay }
  })

  it.each([
    { endpointTypes: [vertex], expected: false },
    { endpointTypes: [generation], expected: true },
    { endpointTypes: [chat], expected: true },
    { endpointTypes: [vertex, generation], expected: false },
    { endpointTypes: [generation, vertex], expected: true },
    { endpointTypes: [], expected: false }
  ])('uses the first model endpoint or the Vertex default for $endpointTypes', ({ endpointTypes, expected }) => {
    expect(supportsMaskedEditing(modelId, mixed, { endpointTypes })).toBe(expected)
  })

  it('inherits Vertex when the model or its endpoints are omitted', () => {
    expect(supportsMaskedEditing(modelId, mixed)).toBe(false)
    expect(supportsMaskedEditing(modelId, mixed, {})).toBe(false)
  })

  it('allows a compatible edit endpoint without a generation slot under a Vertex default', () => {
    const editProvider = provider({
      defaultChatEndpoint: vertex,
      endpointConfigs: { [vertex]: vertexConfig, [edit]: relay }
    })
    expect(supportsMaskedEditing(modelId, editProvider, { endpointTypes: [edit] })).toBe(true)
    expect(supportsMaskedEditing(modelId, editProvider, { endpointTypes: [vertex] })).toBe(false)
  })

  it('honors an explicit Vertex selection over a compatible default', () => {
    const compatible = provider({
      defaultChatEndpoint: chat,
      endpointConfigs: { [vertex]: vertexConfig, [chat]: relay }
    })
    expect(supportsMaskedEditing(modelId, compatible)).toBe(true)
    expect(supportsMaskedEditing(modelId, compatible, { endpointTypes: [vertex] })).toBe(false)
  })

  it.each([undefined, { baseUrl: relay.baseUrl }])(
    'does not inherit Vertex when the selected generation config is %j',
    (config) => {
      const selected = provider({
        defaultChatEndpoint: vertex,
        endpointConfigs: { [vertex]: vertexConfig, [generation]: config }
      })
      expect(supportsMaskedEditing(modelId, selected, { endpointTypes: [generation] })).toBe(true)
    }
  )

  it('hides the mask when the image-edit dialect is JSON images (no mask field)', () => {
    const jsonDialect = provider({
      defaultChatEndpoint: chat,
      endpointConfigs: {
        [chat]: relay,
        [edit]: { ...relay, dialect: { imageEditDialect: 'json-images' } }
      }
    })
    expect(supportsMaskedEditing(modelId, jsonDialect, { endpointTypes: [edit] })).toBe(false)
    expect(supportsMaskedEditing(modelId, jsonDialect)).toBe(false)

    const multipartDialect = provider({
      defaultChatEndpoint: chat,
      endpointConfigs: {
        [chat]: relay,
        [edit]: { ...relay, dialect: { imageEditDialect: 'openai-multipart' } }
      }
    })
    expect(supportsMaskedEditing(modelId, multipartDialect, { endpointTypes: [edit] })).toBe(true)
  })

  it('keeps native Gemini masks when a persisted JSON dialect cannot take effect there', () => {
    // Built-in Gemini resolves image calls to the native `google` adapter,
    // where AiService never activates the JSON model — a persisted
    // `json-images` override is inert and must not strip the mask.
    const geminiJson = provider({
      id: 'gemini',
      defaultChatEndpoint: vertex,
      endpointConfigs: {
        [vertex]: { baseUrl: 'https://generativelanguage.googleapis.com', adapterFamily: 'google' },
        [edit]: { dialect: { imageEditDialect: 'json-images' } }
      }
    })
    expect(supportsMaskedEditing(modelId, geminiJson, { endpointTypes: [vertex] })).toBe(true)
    expect(supportsMaskedEditing(modelId, geminiJson)).toBe(true)
  })
})
