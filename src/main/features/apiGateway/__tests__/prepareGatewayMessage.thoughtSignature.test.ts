import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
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
  return mockApplicationFactory({
    ...defaultServiceInstances,
    ApiGatewayService: {
      isInternalRequest: () => false,
      getAgentSessionId: () => undefined,
      getCredentialScope: () => undefined
    }
  })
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

describe('prepareGatewayMessage OpenAI thought-signature scoping', () => {
  beforeEach(() => {
    MockMainCacheServiceUtils.resetMocks()
    mocks.getProvider.mockReturnValue(moonshotProvider)
    mocks.listModels.mockReturnValue([carbonModel])
  })

  it('scopes cached signatures by call ordinal when the same session reuses call_0 across turns', async () => {
    const context = makeAgentContext()

    const turn1 = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: context,
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [{ role: 'user', content: 'Turn 1' }]
      }
    })
    turn1.adapterOptions.onToolThoughtSignature?.({
      index: 0,
      toolCallId: 'call_0',
      toolName: 'read',
      input: {},
      thoughtSignature: 'sig-turn-1'
    })

    const turn2Start = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: context,
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [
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
      }
    })

    const partsBeforeTurn2Write = dynamicToolParts(turn2Start.convertedMessages)
    expect(partsBeforeTurn2Write).toHaveLength(2)
    expect(partsBeforeTurn2Write[0]?.callProviderMetadata).toEqual({ google: { thoughtSignature: 'sig-turn-1' } })
    expect(partsBeforeTurn2Write[1]).not.toHaveProperty('callProviderMetadata')

    // Write Turn 2's own signature for a subsequent call_0 at ordinal 1.
    const turn2Decision = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: context,
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [
          { role: 'user', content: 'Turn 1' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'read', arguments: '{}' } }]
          },
          { role: 'tool', tool_call_id: 'call_0', content: 'ok' },
          { role: 'assistant', content: 'Turn 1 done' },
          { role: 'user', content: 'Turn 2' }
        ]
      }
    })
    turn2Decision.adapterOptions.onToolThoughtSignature?.({
      index: 0,
      toolCallId: 'call_0',
      toolName: 'read',
      input: {},
      thoughtSignature: 'sig-turn-2'
    })

    const turn2Replay = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: context,
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [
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
      }
    })

    const partsAfterTurn2Write = dynamicToolParts(turn2Replay.convertedMessages)
    expect(partsAfterTurn2Write).toHaveLength(2)
    expect(partsAfterTurn2Write[0]?.callProviderMetadata).toEqual({ google: { thoughtSignature: 'sig-turn-1' } })
    expect(partsAfterTurn2Write[1]?.callProviderMetadata).toEqual({ google: { thoughtSignature: 'sig-turn-2' } })
  })

  it('checks foreign provenance before cache restoration so cached signatures cannot bypass omission', async () => {
    const context = makeAgentContext()
    const seed = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: context,
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [{ role: 'user', content: 'Seed' }]
      }
    })
    seed.adapterOptions.onToolThoughtSignature?.({
      index: 0,
      toolCallId: 'call_0',
      toolName: 'read',
      input: {},
      thoughtSignature: 'sig-cached'
    })

    const prepared = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext({ omitGeminiSignaturesFor: new Set([0]) }),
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

  it('does not attach onToolThoughtSignature for readOnlyFork requests', async () => {
    const prepared = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext({ readOnlyFork: true }),
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [{ role: 'user', content: 'Fork predict' }]
      }
    })

    expect(prepared.adapterOptions.onToolThoughtSignature).toBeUndefined()
  })

  it('neither reads nor writes cached signatures for non-agent requests', async () => {
    const agentSeed = await prepareGatewayMessage({
      inputFormat: 'openai',
      outputFormat: 'openai',
      agentContext: makeAgentContext(),
      params: {
        model: 'moonshot:gemini-4-carbon',
        messages: [{ role: 'user', content: 'Seed' }]
      }
    })
    agentSeed.adapterOptions.onToolThoughtSignature?.({
      index: 0,
      toolCallId: 'call_0',
      toolName: 'read',
      input: {},
      thoughtSignature: 'sig-agent'
    })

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

    expect(nonAgent.adapterOptions.onToolThoughtSignature).toBeUndefined()
    const [part] = dynamicToolParts(nonAgent.convertedMessages)
    expect(part).not.toHaveProperty('callProviderMetadata')
  })
})
