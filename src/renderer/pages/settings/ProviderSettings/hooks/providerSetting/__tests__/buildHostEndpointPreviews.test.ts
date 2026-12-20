import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { buildHostEndpointPreviews } from '../buildHostEndpointPreviews'

const buildAzureParams = (apiVersion?: string): Parameters<typeof buildHostEndpointPreviews>[0] => ({
  provider: {
    id: 'azure-openai',
    name: 'Azure OpenAI',
    authType: 'iam-azure',
    apiKeys: [],
    reportsActualCost: false,
    isEnabled: true,
    settings: apiVersion !== undefined ? { apiVersion } : {}
  },
  authConfig: null,
  primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  apiHost: 'https://example.openai.azure.com/',
  anthropicApiHost: '',
  providerAnthropicHost: ''
})

describe('buildHostEndpointPreviews — Azure apiVersion', () => {
  it.each([
    ['2024-02-01', '2024-02-01'],
    ['  2024-12-01-preview  ', '2024-12-01-preview'],
    ['preview', 'preview'],
    ['v1', 'v1'],
    [undefined, 'v1'],
    ['', 'v1'],
    ['   ', 'v1']
  ])('keeps the chat endpoint for apiVersion %s', (apiVersion, previewVersion) => {
    const { hostPreview } = buildHostEndpointPreviews(buildAzureParams(apiVersion))

    expect(hostPreview).toBe(`https://example.openai.azure.com/v1/chat/completions?apiVersion=${previewVersion}`)
  })

  it.each([
    [undefined, 'v1'],
    ['2024-12-01-preview', '2024-12-01-preview']
  ])('uses the selected Responses endpoint for apiVersion %s', (apiVersion, previewVersion) => {
    const { hostPreview } = buildHostEndpointPreviews({
      ...buildAzureParams(apiVersion),
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES
    })

    expect(hostPreview).toBe(`https://example.openai.azure.com/v1/responses?apiVersion=${previewVersion}`)
  })
})

describe('Gateway adapter preview', () => {
  it('routes a custom-id provider on the gateway adapter to /language-model', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'my-gateway',
        name: 'My Gateway',
        authType: 'api-key',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {},
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://ai-gateway.vercel.sh/v1/ai',
            adapterFamily: 'gateway'
          }
        }
      },
      authConfig: null,
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      apiHost: 'https://ai-gateway.vercel.sh/v1/ai',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('https://ai-gateway.vercel.sh/v1/ai/language-model')
  })
})

describe('GitHub Copilot preview', () => {
  const copilotEndpointConfigs = {
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
      baseUrl: 'https://api.githubcopilot.com/',
      adapterFamily: 'github-copilot-openai-compatible'
    }
  }

  it('shows no preview for the canonical Copilot provider (path is model-dependent)', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'copilot',
        name: 'Github Copilot',
        authType: 'oauth',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {},
        endpointConfigs: copilotEndpointConfigs
      },
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      apiHost: 'https://api.githubcopilot.com/',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('')
  })

  it('shows no preview for a custom-id provider on the Copilot adapter', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'my-copilot',
        name: 'My Copilot',
        authType: 'oauth',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {},
        endpointConfigs: copilotEndpointConfigs
      },
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      apiHost: 'https://api.githubcopilot.com/',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('')
  })
})

describe('OAuth CLI raw-base providers (Codex / Grok CLI)', () => {
  // Production (`buildCodexConfig`/`buildGrokCliConfig`) matches these
  // providers by id and posts to the raw configured host with no version
  // segment added, so the preview must not append `/v1` either.
  it.each([
    ['openai-codex', 'https://chatgpt.com/backend-api/codex', 'https://chatgpt.com/backend-api/codex/responses'],
    ['openai-codex', 'https://chatgpt.com/backend-api/codex//', 'https://chatgpt.com/backend-api/codex/responses'],
    ['grok-cli', 'https://cli-chat-proxy.grok.com/v1', 'https://cli-chat-proxy.grok.com/v1/responses'],
    ['grok-cli', 'https://cli-chat-proxy.grok.com', 'https://cli-chat-proxy.grok.com/responses'],
    ['grok-cli', ' https://cli-chat-proxy.grok.com/v1// ', 'https://cli-chat-proxy.grok.com/v1/responses']
  ])('previews %s at %s without adding a version segment', (providerId, apiHost, expected) => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: {
        id: providerId,
        name: providerId,
        authType: 'oauth',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {},
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: apiHost.trim(), adapterFamily: 'openai' }
        }
      },
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      apiHost,
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe(expected)
  })
})

describe('Repeated trailing slashes', () => {
  const customProvider: Parameters<typeof buildHostEndpointPreviews>[0]['provider'] = {
    id: 'custom',
    name: 'Custom',
    authType: 'api-key',
    apiKeys: [],
    reportsActualCost: false,
    isEnabled: true,
    settings: {}
  }

  it('collapses repeated trailing slashes on a versioned chat host', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: customProvider,
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      apiHost: 'https://api.example.com/v1//',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('https://api.example.com/v1/chat/completions')
  })

  it('collapses repeated trailing slashes on a versioned Gemini host', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: customProvider,
      primaryEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      apiHost: 'https://generativelanguage.googleapis.com/v1beta//',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent')
  })

  it.each(['https://relay.example/v1beta//', 'https://relay.example/v1beta// ', 'https://relay.example/v1//'])(
    're-derives the NewAPI version for a host with repeated trailing slashes (%s)',
    (apiHost) => {
      const { hostPreview } = buildHostEndpointPreviews({
        provider: {
          ...customProvider,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
              baseUrl: 'https://relay.example',
              adapterFamily: 'newapi'
            }
          }
        },
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost,
        anthropicApiHost: '',
        providerAnthropicHost: ''
      })

      expect(hostPreview).toBe('https://relay.example/v1/chat/completions')
    }
  )

  it('collapses repeated trailing slashes on the Anthropic preview', () => {
    const { anthropicHostPreview } = buildHostEndpointPreviews({
      provider: customProvider,
      primaryEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      apiHost: 'https://api.example.com',
      anthropicApiHost: 'https://anthropic.example.com/v1//',
      providerAnthropicHost: ''
    })

    expect(anthropicHostPreview).toBe('https://anthropic.example.com/v1/messages')
  })
})

describe('Anthropic endpoint preview', () => {
  it.each([
    [' https://draft.example.com ', 'https://saved.example.com', 'https://draft.example.com/v1/messages'],
    ['ftp://invalid', 'https://saved.example.com', 'https://saved.example.com/v1/messages'],
    ['ftp://invalid', 'ftp://old', ''],
    ['', '', '']
  ])('previews draft "%s" with saved address "%s"', (anthropicApiHost, providerAnthropicHost, expected) => {
    const { anthropicHostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'custom',
        name: 'Custom',
        authType: 'api-key',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {}
      },
      apiHost: providerAnthropicHost,
      primaryEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      anthropicApiHost,
      providerAnthropicHost
    })
    expect(anthropicHostPreview).toBe(expected)
  })
})
