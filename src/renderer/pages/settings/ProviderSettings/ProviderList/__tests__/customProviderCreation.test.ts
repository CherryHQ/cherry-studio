import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import {
  buildCustomProviderCreationPayload,
  buildCustomProviderEndpointPreview,
  findInvalidCustomProviderCreationUrl,
  findInvalidCustomProviderEndpointUrl,
  getCustomProviderDefaultChatEndpoint
} from '../customProviderCreation'

describe('custom provider creation', () => {
  it.each([
    ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    ENDPOINT_TYPE.OPENAI_RESPONSES,
    ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
  ] as const)('uses a single configured %s endpoint as the default', (endpointType) => {
    const payload = buildCustomProviderCreationPayload({
      endpointUrls: {
        [endpointType]: ' https://api.example.com '
      }
    })

    expect(payload).toEqual({
      defaultChatEndpoint: endpointType,
      endpointConfigs: {
        [endpointType]: { baseUrl: 'https://api.example.com' }
      }
    })
  })

  it('keeps endpoint URLs independent and respects the preferred chat endpoint', () => {
    const payload = buildCustomProviderCreationPayload({
      endpointUrls: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: 'https://chat.example.com',
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: 'https://responses.example.com',
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'https://anthropic.example.com',
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: 'https://gemini.example.com'
      },
      preferredChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    })

    expect(payload.defaultChatEndpoint).toBe(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    expect(payload.endpointConfigs).toEqual({
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat.example.com' },
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://responses.example.com' },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://anthropic.example.com' },
      [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://gemini.example.com' }
    })
    expect(payload).not.toHaveProperty('presetProviderId')
  })

  it('falls back to the first configured canonical text endpoint when the preferred endpoint is empty', () => {
    const endpointUrls = {
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: 'https://responses.example.com',
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'https://anthropic.example.com'
    }

    expect(getCustomProviderDefaultChatEndpoint(endpointUrls, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe(
      ENDPOINT_TYPE.OPENAI_RESPONSES
    )
  })

  it('includes independent image generation and editing URLs', () => {
    const payload = buildCustomProviderCreationPayload({
      endpointUrls: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'https://api.example.com',
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: ' https://images.example.com ',
        [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: ' https://edits.example.com '
      }
    })

    expect(payload.endpointConfigs).toEqual({
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.example.com' },
      [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://images.example.com' },
      [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: 'https://edits.example.com' }
    })
  })

  it.each([
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'https://api.example.com/v1/chat/completions'],
    [ENDPOINT_TYPE.OPENAI_RESPONSES, 'https://api.example.com/v1/responses'],
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'https://api.example.com/v1/messages'],
    [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'https://api.example.com/v1/models/{model}:generateContent'],
    [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, 'https://api.example.com/v1/images/generations'],
    [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT, 'https://api.example.com/v1/images/edits']
  ] as const)('builds the %s request path preview', (endpointType, expectedPreview) => {
    expect(buildCustomProviderEndpointPreview('https://api.example.com/v1/', endpointType)).toBe(expectedPreview)
  })

  it('collapses repeated trailing slashes in the request path preview', () => {
    expect(
      buildCustomProviderEndpointPreview('https://api.example.com/v1//', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    ).toBe('https://api.example.com/v1/chat/completions')
    expect(
      buildCustomProviderEndpointPreview(
        'https://generativelanguage.googleapis.com/v1beta//',
        ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      )
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent')
  })

  it('preserves an explicit API version in the request path preview', () => {
    expect(
      buildCustomProviderEndpointPreview(' https://api.example.com/custom/v2/ ', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    ).toBe('https://api.example.com/custom/v2/chat/completions')
  })

  it.each([
    [
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      'https://api.deepseek.com/v1/chat/completions#',
      'https://api.deepseek.com/v1/chat/completions'
    ],
    [
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      'https://api.deepseek.com/chat/completions#',
      'https://api.deepseek.com/chat/completions'
    ],
    [ENDPOINT_TYPE.OPENAI_RESPONSES, 'https://api.openai.com/v1/responses#', 'https://api.openai.com/v1/responses'],
    [
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      'https://api.anthropic.com/v1/messages#',
      'https://api.anthropic.com/v1/messages'
    ],
    [
      ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
      'https://open.cherryin.net/v1/images/generations#',
      'https://open.cherryin.net/v1/images/generations'
    ],
    [
      ENDPOINT_TYPE.OPENAI_IMAGE_EDIT,
      'https://open.cherryin.net/v1/images/edits#',
      'https://open.cherryin.net/v1/images/edits'
    ],
    [
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      'https://api.example.com/custom#',
      'https://api.example.com/custom/chat/completions'
    ],
    [
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      'https://relay.example/tenant/messages#',
      'https://relay.example/tenant/messages/chat/completions'
    ],
    [
      ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      'https://relay.example/v1beta/models/gemini-2.5-flash:generateContent#',
      'https://relay.example/v1beta/models/{model}:generateContent'
    ]
  ] as const)('does not duplicate %s when custom URL ends with # (%s) (#30331)', (endpointType, url, expected) => {
    expect(buildCustomProviderEndpointPreview(url, endpointType)).toBe(expected)
  })

  it('requires at least one text endpoint even when an image endpoint is configured', () => {
    expect(
      findInvalidCustomProviderCreationUrl({
        endpointUrls: {
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: 'https://images.example.com'
        }
      })
    ).toEqual({ field: 'textEndpointRequired' })
  })

  it('blocks creation and hides the request preview for a space in the hostname', () => {
    const endpointType = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const url = 'https://example .com/v1'
    expect(findInvalidCustomProviderCreationUrl({ endpointUrls: { [endpointType]: url } })).toEqual({
      field: 'endpointUrl',
      endpointType
    })
    expect(buildCustomProviderEndpointPreview(url, endpointType)).toBe('')
  })

  it('identifies the invalid endpoint URL and suppresses its preview', () => {
    const input = {
      endpointUrls: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: 'https://api.example.com',
        [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: 'ftp://edits.example.com'
      }
    }

    expect(findInvalidCustomProviderCreationUrl(input)).toEqual({
      field: 'endpointUrl',
      endpointType: ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
    })
    expect(
      buildCustomProviderEndpointPreview(
        input.endpointUrls[ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
      )
    ).toBe('')
  })

  it('allows empty endpoint URLs while validating every configured endpoint', () => {
    expect(findInvalidCustomProviderEndpointUrl({})).toBeNull()
    expect(
      findInvalidCustomProviderEndpointUrl({
        [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: 'not-a-url'
      })
    ).toEqual({
      field: 'endpointUrl',
      endpointType: ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
    })
  })

  it('stores completePath only for endpoints that opted in', () => {
    const payload = buildCustomProviderCreationPayload({
      endpointUrls: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: ' https://api.example.com/v1/chat/completions# ',
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'https://anthropic.example.com/v1/messages'
      },
      completePathEndpoints: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: true
      }
    })

    expect(payload.endpointConfigs).toEqual({
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://api.example.com/v1/chat/completions#',
        completePath: true
      },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://anthropic.example.com/v1/messages' }
    })
  })

  it('previews the configured URL as-is when completePath is enabled', () => {
    expect(
      buildCustomProviderEndpointPreview(
        ' https://api.example.com/custom/generate?key=1# ',
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        true
      )
    ).toBe('https://api.example.com/custom/generate?key=1')
  })

  it('accepts valid optional endpoint URLs', () => {
    expect(
      findInvalidCustomProviderCreationUrl({
        endpointUrls: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: 'https://api.example.com',
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'https://anthropic.example.com',
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: 'https://images.example.com'
        }
      })
    ).toBeNull()
  })
})
