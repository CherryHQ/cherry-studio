import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { AgentGatewayContext } from '../gatewayRequest'
import { prepareGatewayMessage } from '../prepareGatewayMessage'

const mocks = vi.hoisted(() => ({
  getProvider: vi.fn(),
  listModels: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    ...defaultServiceInstances,
    ApiGatewayService: {
      isInternalRequest: () => false,
      getAgentSessionId: () => undefined,
      getCredentialScope: () => undefined
    }
  }
  return mockApplicationFactory(overrides)
})
vi.mock('@data/services/ProviderService', () => ({
  providerService: { getByProviderId: mocks.getProvider }
}))
vi.mock('@data/services/ModelService', () => ({
  modelService: { list: mocks.listModels }
}))

const moonshotProvider: Provider = {
  id: 'moonshot',
  name: 'Moonshot Custom',
  isEnabled: true,
  orderKey: 'a1',
  apiKeys: [{ id: 'k1', key: 'secret', isEnabled: true }],
  endpointConfigs: {
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
      baseUrl: 'https://moonshot.test/v1',
      adapterFamily: 'openai-compatible'
    }
  },
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
} as unknown as Provider

const carbonModel = {
  id: 'moonshot::gemini-4-carbon',
  providerId: 'moonshot',
  modelId: 'gemini-4-carbon',
  name: 'gemini-4-carbon',
  capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
  supportsStreaming: true,
  isEnabled: true,
  orderKey: 'a1',
  endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
}

function makeAgentContext(overrides: Partial<AgentGatewayContext> = {}): AgentGatewayContext {
  return {
    agentSessionId: 'session-mt',
    agentContextId: 'ctx-mt',
    cacheSessionId: 'cache-mt',
    replayRouteId: 'route-moonshot-carbon',
    reasoningEffort: 'default',
    fastMode: false,
    resolveUsage: () => undefined,
    ...overrides
  }
}

function dynamicToolParts(messages: Array<{ parts: ReadonlyArray<{ type: string; callProviderMetadata?: unknown }> }>) {
  return messages.flatMap((m) => m.parts.filter((p) => p.type === 'dynamic-tool'))
}

describe('prepareGatewayMessage OpenAI thought-signature restoration', () => {
  beforeEach(() => {
    mocks.getProvider.mockReturnValue(moonshotProvider)
    mocks.listModels.mockReturnValue([carbonModel])
  })

  it('restores geminiToolSignatures by call ordinal when the same session reuses call_0 across turns', async () => {
    const messages = [
      { role: 'user', content: 'Turn 1' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'read', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'call_0', content: 'ok' },
      { role: 'assistant', content: 'Turn 1 done' },
      { role: 'user', content: 'Turn 2' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'read', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'call_0', content: 'ok-2' }
    ]

    const firstOnly = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext({
        geminiToolSignatures: new Map([[0, { toolCallId: 'call_0', toolName: 'read', thoughtSignature: 'sig-turn-1' }]])
      }),
      params: { model: 'moonshot:gemini-4-carbon', messages }
    })

    const partsFirstOnly = dynamicToolParts(firstOnly.convertedMessages)
    expect(partsFirstOnly).toHaveLength(2)
    expect(partsFirstOnly[0]?.callProviderMetadata).toEqual({ google: { thoughtSignature: 'sig-turn-1' } })
    expect(partsFirstOnly[1]).not.toHaveProperty('callProviderMetadata')

    const both = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext({
        geminiToolSignatures: new Map([
          [0, { toolCallId: 'call_0', toolName: 'read', thoughtSignature: 'sig-turn-1' }],
          [1, { toolCallId: 'call_0', toolName: 'read', thoughtSignature: 'sig-turn-2' }]
        ])
      }),
      params: { model: 'moonshot:gemini-4-carbon', messages }
    })

    const partsBoth = dynamicToolParts(both.convertedMessages)
    expect(partsBoth).toHaveLength(2)
    expect(partsBoth[0]?.callProviderMetadata).toEqual({ google: { thoughtSignature: 'sig-turn-1' } })
    expect(partsBoth[1]?.callProviderMetadata).toEqual({ google: { thoughtSignature: 'sig-turn-2' } })
  })

  it('checks foreign provenance before geminiToolSignatures so foreign calls cannot restore signatures', async () => {
    const prepared = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext({
        omitGeminiSignaturesFor: new Set([0]),
        geminiToolSignatures: new Map([
          [0, { toolCallId: 'call_0', toolName: 'read', thoughtSignature: 'sig-should-not-restore' }]
        ])
      }),
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [
          { role: 'user', content: 'Hi' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'read', arguments: '{}' } }]
          },
          { role: 'tool', tool_call_id: 'call_0', content: 'ok' }
        ]
      }
    })

    const [part] = dynamicToolParts(prepared.convertedMessages)
    expect(part?.callProviderMetadata).toEqual({ cherry: { omitGeminiThoughtSignature: true } })
  })

  it('refuses to restore a signature when toolCallId or toolName does not match the ordinal entry', async () => {
    const messages = [
      { role: 'user', content: 'Hi' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'read', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'call_0', content: 'ok' }
    ]

    const idMismatch = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext({
        geminiToolSignatures: new Map([
          [0, { toolCallId: 'call_other', toolName: 'read', thoughtSignature: 'sig-wrong-id' }]
        ])
      }),
      params: { model: 'moonshot:gemini-4-carbon', messages }
    })
    expect(dynamicToolParts(idMismatch.convertedMessages)[0]).not.toHaveProperty('callProviderMetadata')

    const nameMismatch = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext({
        geminiToolSignatures: new Map([
          [0, { toolCallId: 'call_0', toolName: 'write', thoughtSignature: 'sig-wrong-name' }]
        ])
      }),
      params: { model: 'moonshot:gemini-4-carbon', messages }
    })
    expect(dynamicToolParts(nameMismatch.convertedMessages)[0]).not.toHaveProperty('callProviderMetadata')
  })

  it('preserves an incoming extra_content thought_signature instead of overwriting it', async () => {
    const prepared = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext({
        geminiToolSignatures: new Map([
          [0, { toolCallId: 'call_0', toolName: 'read', thoughtSignature: 'sig-from-pi' }]
        ])
      }),
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [
          { role: 'user', content: 'Hi' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_0',
                type: 'function',
                function: { name: 'read', arguments: '{}' },
                extra_content: { google: { thought_signature: 'sig-wire' } }
              }
            ]
          },
          { role: 'tool', tool_call_id: 'call_0', content: 'ok' }
        ]
      }
    })

    const [part] = dynamicToolParts(prepared.convertedMessages)
    expect(part?.callProviderMetadata).toEqual({
      openaiCompatible: { extra_content: { google: { thought_signature: 'sig-wire' } } }
    })
  })

  it('does not attach thought signatures for non-agent requests', async () => {
    const nonAgent = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [
          { role: 'user', content: 'Hi' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'read', arguments: '{}' } }]
          },
          { role: 'tool', tool_call_id: 'call_0', content: 'ok' }
        ]
      }
    })

    const [part] = dynamicToolParts(nonAgent.convertedMessages)
    expect(part).not.toHaveProperty('callProviderMetadata')
  })
})
