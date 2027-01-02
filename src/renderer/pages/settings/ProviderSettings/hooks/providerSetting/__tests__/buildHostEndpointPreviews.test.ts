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

describe('buildHostEndpointPreviews — Azure suppression', () => {
  // Production posts Azure models to deployment URLs (`formatAzureBaseURL` +
  // the Azure SDK), so no generic `<host>/chat/completions?apiVersion=…`
  // preview is exact. The helper itself suppresses the preview (mirroring the
  // `ApiHost` render gate) instead of pinning a derived URL no surface shows.
  it.each(['2024-02-01', 'preview', 'v1', undefined, '', '   '])('shows no preview for apiVersion %s', (apiVersion) => {
    const { hostPreview } = buildHostEndpointPreviews(buildAzureParams(apiVersion))

    expect(hostPreview).toBe('')
  })

  it('shows no preview for the Responses endpoint either', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      ...buildAzureParams('2024-12-01-preview'),
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES
    })

    expect(hostPreview).toBe('')
  })
})

describe('Gateway adapter preview', () => {
  // Production routes gateway-adapter providers to `/language-model`, which
  // this preview intentionally does not claim to derive — the helper
  // suppresses instead of pinning a URL the render gate hides.
  it('shows no preview for a custom-id provider on the gateway adapter', () => {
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

    expect(hostPreview).toBe('')
  })

  it('shows no preview for a preset-gateway provider without the adapter family', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'my-gateway-2',
        presetProviderId: 'gateway',
        name: 'My Gateway 2',
        authType: 'api-key',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {}
      },
      authConfig: null,
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      apiHost: 'https://ai-gateway.vercel.sh/v1/ai',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('')
  })
})

describe('Vertex suppression', () => {
  it('shows no preview for an iam-gcp provider', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'vertexai',
        name: 'Vertex AI',
        authType: 'iam-gcp',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {}
      },
      authConfig: null,
      primaryEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      apiHost: 'https://us-central1-aiplatform.googleapis.com',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('')
  })
})

describe('Non-derivable adapter families and managed providers', () => {
  // Production selects these SDKs by `adapterFamily`, so a custom row can
  // carry one without tripping the authType/id-based Azure/Vertex checks.
  // Their SDKs own the request path, so the generic preview must be hidden.
  it.each([
    ['azure', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    ['azure-responses', ENDPOINT_TYPE.OPENAI_RESPONSES],
    ['google-vertex', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT],
    ['bedrock', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
  ] as const)('shows no preview for the %s adapter family', (adapterFamily, primaryEndpoint) => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'custom-adapter',
        name: 'Custom Adapter',
        authType: 'api-key',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {},
        endpointConfigs: {
          [primaryEndpoint]: { baseUrl: 'https://api.example.com', adapterFamily }
        }
      },
      primaryEndpoint,
      apiHost: 'https://api.example.com',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('')
  })

  it('shows no preview for managed Cherry Cloud, whose builder ignores the configured host', () => {
    const { hostPreview, anthropicHostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'cherryai-subscription',
        name: 'Cherry Cloud',
        authType: 'api-key',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {},
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' }
        }
      },
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      apiHost: 'https://api.example.com',
      anthropicApiHost: 'https://anthropic.example.com',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('')
    expect(anthropicHostPreview).toBe('')
  })
})

describe('Legacy NewAPI id without adapter family', () => {
  it('keeps the verbatim host, matching production no-version formatting', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: {
        id: 'new-api',
        name: 'New API',
        authType: 'api-key',
        apiKeys: [],
        reportsActualCost: false,
        isEnabled: true,
        settings: {},
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example' }
        }
      },
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      apiHost: 'https://relay.example',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('https://relay.example/chat/completions')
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

describe('Model-routed gateway preview', () => {
  // AiHubMix and Dmxapi choose an endpoint per model (`resolveGatewayChatRoute`);
  // e.g. AiHubMix gpt-4o-mini posts to `/v1/responses` while the primary
  // chat-completions host preview would claim `/v1/chat/completions`.
  const aihubmixEndpointConfigs = {
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://aihubmix.com', adapterFamily: 'aihubmix' },
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://aihubmix.com/v1', adapterFamily: 'aihubmix' },
    [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://aihubmix.com/v1', adapterFamily: 'aihubmix' },
    [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
      baseUrl: 'https://aihubmix.com/gemini/v1beta',
      adapterFamily: 'aihubmix'
    }
  }
  const dmxapiEndpointConfigs = {
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://www.dmxapi.cn', adapterFamily: 'dmxapi' },
    [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://www.dmxapi.cn/v1beta/', adapterFamily: 'dmxapi' },
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://www.dmxapi.cn', adapterFamily: 'dmxapi' }
  }
  const buildParams = (
    identity: { id: string; presetProviderId?: string },
    endpointConfigs: Parameters<typeof buildHostEndpointPreviews>[0]['provider']['endpointConfigs'],
    apiHost: string,
    providerAnthropicHost: string
  ): Parameters<typeof buildHostEndpointPreviews>[0] => ({
    provider: {
      ...identity,
      name: 'Model-routed gateway',
      authType: 'api-key',
      apiKeys: [],
      reportsActualCost: false,
      isEnabled: true,
      settings: {},
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs
    },
    authConfig: null,
    primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    apiHost,
    anthropicApiHost: '',
    providerAnthropicHost
  })

  it.each([
    ['canonical AiHubMix', { id: 'aihubmix' }],
    ['cloned AiHubMix', { id: 'custom-aihubmix', presetProviderId: 'aihubmix' }]
  ])('shows no primary-host preview for %s (request path is model-dependent)', (_label, identity) => {
    const { hostPreview } = buildHostEndpointPreviews(
      buildParams(identity, aihubmixEndpointConfigs, 'https://aihubmix.com/v1', 'https://aihubmix.com')
    )

    expect(hostPreview).toBe('')
  })

  it.each([
    ['canonical Dmxapi', { id: 'dmxapi' }],
    ['cloned Dmxapi', { id: 'custom-dmxapi', presetProviderId: 'dmxapi' }]
  ])('shows no primary-host preview for %s (request path is model-dependent)', (_label, identity) => {
    const { hostPreview } = buildHostEndpointPreviews(
      buildParams(identity, dmxapiEndpointConfigs, 'https://www.dmxapi.cn', 'https://www.dmxapi.cn')
    )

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

describe('Trailing-# full endpoint preview (#30331)', () => {
  const deepseekProvider: Parameters<typeof buildHostEndpointPreviews>[0]['provider'] = {
    id: 'deepseek',
    presetProviderId: 'deepseek',
    name: 'DeepSeek',
    authType: 'api-key',
    apiKeys: [],
    reportsActualCost: false,
    isEnabled: true,
    settings: {},
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://api.deepseek.com',
        adapterFamily: 'deepseek'
      }
    }
  }
  const geminiProvider: Parameters<typeof buildHostEndpointPreviews>[0]['provider'] = {
    id: 'gemini',
    presetProviderId: 'gemini',
    name: 'Gemini',
    authType: 'api-key',
    apiKeys: [],
    reportsActualCost: false,
    isEnabled: true,
    settings: {},
    endpointConfigs: {
      [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
        baseUrl: 'https://generativelanguage.googleapis.com',
        adapterFamily: 'google'
      }
    }
  }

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
    [
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      'https://api.deepseek.com/v1/chat/completions/# ',
      'https://api.deepseek.com/v1/chat/completions'
    ],
    [ENDPOINT_TYPE.OPENAI_RESPONSES, 'https://api.openai.com/v1/responses#', 'https://api.openai.com/v1/responses'],
    [
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      'https://api.anthropic.com/v1/messages#',
      'https://api.anthropic.com/v1/messages'
    ],
    [
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      'https://api.example.com/custom#',
      'https://api.example.com/custom/chat/completions'
    ]
  ])('does not duplicate the %s endpoint segment for %s', (primaryEndpoint, apiHost, expected) => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: deepseekProvider,
      primaryEndpoint,
      apiHost,
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe(expected)
  })

  it('does not duplicate /messages on anthropicHostPreview for a trailing-# full endpoint', () => {
    const { anthropicHostPreview } = buildHostEndpointPreviews({
      provider: deepseekProvider,
      primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      apiHost: 'https://api.deepseek.com',
      anthropicApiHost: 'https://api.deepseek.com/anthropic/v1/messages#',
      providerAnthropicHost: ''
    })

    expect(anthropicHostPreview).toBe('https://api.deepseek.com/anthropic/v1/messages')
  })

  it('previews a saved Gemini streaming endpoint as streamGenerateContent?alt=sse', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: geminiProvider,
      primaryEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      apiHost: 'http://127.0.0.1:4010/v1beta/models/gemini-2.5-flash:streamGenerateContent#',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('http://127.0.0.1:4010/v1beta/models/{model}:streamGenerateContent?alt=sse')
  })

  it('keeps the non-streaming preview for a saved Gemini generateContent endpoint', () => {
    const { hostPreview } = buildHostEndpointPreviews({
      provider: geminiProvider,
      primaryEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      apiHost: 'http://127.0.0.1:4010/v1beta/models/gemini-2.5-flash:generateContent#',
      anthropicApiHost: '',
      providerAnthropicHost: ''
    })

    expect(hostPreview).toBe('http://127.0.0.1:4010/v1beta/models/{model}:generateContent')
  })
})
