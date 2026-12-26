import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { KnowledgeBase } from '@shared/data/types/knowledge'

const mocks = vi.hoisted(() => ({
  aiEmbedManyMock: vi.fn(),
  getByProviderIdMock: vi.fn()
}))

vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: mocks.getByProviderIdMock
  }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiService: {
      embedMany: mocks.aiEmbedManyMock
    }
  } as Parameters<typeof mockApplicationFactory>[0])
})

const { embedKnowledgeTexts, embedKnowledgeQuery } = await import('../embed')

const KNOWLEDGE_BASE_ID = '11111111-1111-4111-8111-111111111111'

function createBase(overrides: Partial<KnowledgeBase> = {}): KnowledgeBase {
  return {
    orderKey: 'a0',
    id: KNOWLEDGE_BASE_ID,
    name: 'KB',
    groupId: null,
    dimensions: 3,
    embeddingModelId: 'provider::embed',
    rerankModelId: null,
    fileProcessorId: null,
    status: 'completed',
    error: null,
    chunkSize: 1000,
    chunkOverlap: 0,
    chunkStrategy: 'structured',
    chunkSeparator: '\\n\\n',
    documentCount: 10,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z',
    ...overrides
  }
}

describe('knowledge embedding', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    mocks.getByProviderIdMock.mockReturnValue({ id: 'provider', name: 'Provider', isEnabled: true })
    mocks.aiEmbedManyMock.mockImplementation(async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => [0.1, 0.2, 0.3])
    }))
  })

  it('embeds a search query through AiService', async () => {
    await expect(embedKnowledgeQuery(createBase(), 'hello')).resolves.toEqual([0.1, 0.2, 0.3])

    expect(mocks.aiEmbedManyMock).toHaveBeenCalledWith({
      uniqueModelId: 'provider::embed',
      values: ['hello'],
      requestOptions: undefined
    })
  })

  it('embeds an array of texts in order, forwarding the abort signal', async () => {
    const controller = new AbortController()

    const vectors = await embedKnowledgeTexts(createBase(), ['first', 'second'], controller.signal)

    expect(mocks.aiEmbedManyMock).toHaveBeenCalledWith({
      uniqueModelId: 'provider::embed',
      values: ['first', 'second'],
      requestOptions: { signal: controller.signal }
    })
    expect(vectors).toEqual([
      [0.1, 0.2, 0.3],
      [0.1, 0.2, 0.3]
    ])
  })

  it('does not call AiService for empty input', async () => {
    await expect(embedKnowledgeTexts(createBase(), [])).resolves.toEqual([])

    expect(mocks.aiEmbedManyMock).not.toHaveBeenCalled()
  })

  it('throws a knowledge error for an invalid embedding model id', async () => {
    await expect(embedKnowledgeQuery(createBase({ embeddingModelId: 'invalid-model' }), 'hello')).rejects.toThrow(
      `Invalid operation: embed knowledge content - Knowledge base '${KNOWLEDGE_BASE_ID}' has invalid embedding model`
    )

    expect(mocks.aiEmbedManyMock).not.toHaveBeenCalled()
  })

  it('throws a knowledge error when dimensions are missing', async () => {
    await expect(embedKnowledgeQuery(createBase({ dimensions: null }), 'hello')).rejects.toThrow(
      `Invalid operation: embed knowledge content - Knowledge base '${KNOWLEDGE_BASE_ID}' has no embedding dimensions configured`
    )
  })

  it('throws a knowledge error when the vector count differs from the input count', async () => {
    mocks.aiEmbedManyMock.mockResolvedValueOnce({ embeddings: [[0.1, 0.2, 0.3]] })

    await expect(embedKnowledgeTexts(createBase(), ['first', 'second'])).rejects.toThrow(
      `Invalid operation: embed knowledge content - Embedding model returned 1 vectors for 2 inputs in knowledge base '${KNOWLEDGE_BASE_ID}'`
    )
  })

  it('throws a knowledge error when the model returns an empty vector', async () => {
    mocks.aiEmbedManyMock.mockResolvedValueOnce({ embeddings: [[]] })

    await expect(embedKnowledgeQuery(createBase(), 'hello')).rejects.toThrow(
      `Invalid operation: embed knowledge content - Embedding model returned empty vector at index 0 for knowledge base '${KNOWLEDGE_BASE_ID}'`
    )
  })

  it('throws a knowledge error when vector width differs from base dimensions', async () => {
    mocks.aiEmbedManyMock.mockResolvedValueOnce({ embeddings: [[0.1, 0.2]] })

    await expect(embedKnowledgeQuery(createBase(), 'hello')).rejects.toThrow(
      `Invalid operation: embed knowledge content - Embedding model returned vector width 2, expected 3, at index 0 for knowledge base '${KNOWLEDGE_BASE_ID}'`
    )
  })

  it('rejects embedding without calling AiService when the bound provider is disabled', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')
    mocks.getByProviderIdMock.mockReturnValue({ id: 'provider', name: 'Disabled Provider', isEnabled: false })

    const error = {
      code: 'INVALID_OPERATION',
      message: '嵌入模型服务商“Disabled Provider”已停用。请启用该服务商后重试。'
    }
    await expect(embedKnowledgeQuery(createBase(), 'hello')).rejects.toMatchObject(error)
    await expect(embedKnowledgeTexts(createBase(), ['first', 'second'])).rejects.toMatchObject(error)
    expect(mocks.aiEmbedManyMock).not.toHaveBeenCalled()
  })

  it('allows embedding again once the provider is re-enabled', async () => {
    mocks.getByProviderIdMock.mockReturnValueOnce({ id: 'provider', name: 'Provider', isEnabled: false })
    await expect(embedKnowledgeQuery(createBase(), 'blocked')).rejects.toThrow('disabled')
    expect(mocks.aiEmbedManyMock).not.toHaveBeenCalled()

    mocks.getByProviderIdMock.mockReturnValueOnce({ id: 'provider', name: 'Provider', isEnabled: true })
    await expect(embedKnowledgeQuery(createBase(), 'allowed')).resolves.toEqual([0.1, 0.2, 0.3])
    expect(mocks.aiEmbedManyMock).toHaveBeenCalledTimes(1)
  })
})
