/**
 * createAgent Tests
 * Verifies that createAgent resolves model via plugin pipeline and returns a ToolLoopAgent
 */

import type { LanguageModelV3, ProviderV3 } from '@ai-sdk/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { extensionRegistry } from '@cherrystudio/model-runtime/runtime'

import { createAgent } from '../createAgent'

describe('createAgent', () => {
  let mockLanguageModel: LanguageModelV3
  let mockProvider: ProviderV3

  beforeEach(() => {
    vi.restoreAllMocks()

    mockLanguageModel = {
      specificationVersion: 'v3',
      provider: 'openai',
      modelId: 'gpt-4',
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn()
    }

    mockProvider = {
      specificationVersion: 'v3',
      languageModel: vi.fn(() => mockLanguageModel),
      embeddingModel: vi.fn(() => {
        throw new Error('unsupported')
      }),
      imageModel: vi.fn(() => {
        throw new Error('unsupported')
      })
    }
  })

  it('should throw when provider is not registered', async () => {
    await expect(
      createAgent({
        providerId: 'unknown-provider' as any,
        providerSettings: {},
        modelId: 'some-model',
        agentSettings: { tools: {} }
      })
    ).rejects.toThrow('not registered')
  })

  it('should throw when model cannot be resolved', async () => {
    const brokenProvider: ProviderV3 = {
      ...mockProvider,
      languageModel: vi.fn(() => {
        throw new Error('Model not found')
      })
    }
    vi.spyOn(extensionRegistry, 'createProvider').mockResolvedValueOnce(brokenProvider)

    await expect(
      createAgent({
        providerId: 'openai',
        providerSettings: { apiKey: 'sk-test' },
        modelId: 'nonexistent-model',
        agentSettings: { tools: {} }
      })
    ).rejects.toThrow()
  })

  it('resolves languageModel and builds a ToolLoopAgent', async () => {
    vi.spyOn(extensionRegistry, 'createProvider').mockResolvedValueOnce(mockProvider)

    const agent = await createAgent({
      providerId: 'openai',
      providerSettings: { apiKey: 'sk-test' },
      modelId: 'gpt-4',
      agentSettings: { tools: {} }
    })

    expect(agent).toBeDefined()
    expect(mockProvider.languageModel).toHaveBeenCalledWith('gpt-4')
  })
})
