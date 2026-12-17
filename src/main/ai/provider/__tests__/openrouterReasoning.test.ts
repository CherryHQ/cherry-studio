import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import type { JSONValue } from 'ai'
import { describe, expect, it } from 'vitest'

import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { mapReasoningEffortToProviderOptions } from '@main/features/apiGateway/adapters/converters/providerOptionsMapper'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'

import { makeProvider } from '../../__tests__/fixtures/provider'
import { buildCapabilityProviderOptions, mergeCustomProviderParameters } from '../../utils/options'
import { resolveReasoningInvocation } from '../../utils/reasoningSerializers'
import { resolveAiSdkProviderId, resolveEndpointProviderOptionsKey } from '../endpoint'

const endpointType = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
const provider = makeProvider({
  id: 'custom-local',
  endpointConfigs: { [endpointType]: { adapterFamily: 'openrouter' } }
})
const model = {
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false,
  id: 'custom-local::local-reasoner',
  apiModelId: 'local-reasoner',
  providerId: provider.id,
  name: 'local-reasoner',
  endpointTypes: [endpointType],
  capabilities: ['reasoning'],
  reasoning: {
    selectableEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh'] }]
  }
} satisfies Model

async function captureRequest(providerOptions: ProviderOptions) {
  let body: Record<string, unknown> = {}
  let path = ''
  const server = createServer(async (request, response) => {
    path = request.url ?? ''
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    body = JSON.parse(Buffer.concat(chunks).toString())
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(
      'data: {"id":"chat_test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    const sdk = createOpenRouter({ apiKey: 'test', baseURL: `http://127.0.0.1:${port}/v1` })
    const result = await sdk.chat(model.apiModelId).doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      providerOptions
    })
    await result.stream.pipeTo(new WritableStream())
    return { body, path }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
}

describe('custom OpenRouter reasoning request serialization', () => {
  it.each(['gateway', 'chat'] as const)(
    '%s emits the adapter dialect without internal camelCase fields',
    async (entry) => {
      for (const effort of ['none', 'high', 'xhigh', 'default'] as const) {
        const options =
          entry === 'gateway'
            ? (mapReasoningEffortToProviderOptions(provider, model, effort === 'default' ? undefined : effort) ?? {})
            : (buildCapabilityProviderOptions(
                model,
                provider,
                { enableReasoning: true, enableWebSearch: false, enableGenerateImage: false },
                {
                  aiSdkProviderId: resolveAiSdkProviderId(provider, endpointType),
                  runtimeProviderId: 'openrouter',
                  providerOptionsKey: resolveEndpointProviderOptionsKey(provider, {
                    endpointType,
                    baseUrl: 'http://127.0.0.1/v1'
                  }),
                  endpointType,
                  reasoning: resolveReasoningInvocation({
                    selection: effort,
                    model,
                    profile: providerRegistryService.resolveReasoningProfile(provider, model, endpointType).wire
                  })
                }
              ) as ProviderOptions)
        const { body, path } = await captureRequest(options)
        expect(path).toBe('/v1/chat/completions')
        expect(body).not.toHaveProperty('reasoningEffort')
        expect(body).not.toHaveProperty('reasoning_effort')
        if (effort === 'default') expect(body).not.toHaveProperty('reasoning')
        else expect(body.reasoning).toEqual({ effort })
      }
    }
  )

  it('keeps explicit custom reasoning ahead of the generated effort', async () => {
    const generated = mapReasoningEffortToProviderOptions(provider, model, 'xhigh') as Record<
      string,
      Record<string, JSONValue>
    >
    const options = mergeCustomProviderParameters(
      generated,
      {
        openrouter: { reasoning: { effort: 'low', exclude: true }, customFlag: true }
      },
      provider.id,
      'openrouter'
    )
    const { body } = await captureRequest(options)
    expect(body.reasoning).toEqual({ effort: 'low', exclude: true })
    expect(body.customFlag).toBe(true)
    expect(body).not.toHaveProperty('reasoningEffort')
  })
})
