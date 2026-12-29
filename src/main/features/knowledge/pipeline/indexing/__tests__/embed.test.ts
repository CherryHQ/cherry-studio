import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createLocalEmbeddingProvider } from '@main/ai/provider/custom/localEmbedding/localEmbeddingProvider'
import {
  HARRIER_EMBEDDING_DIMENSIONS,
  HARRIER_EMBEDDING_UNIQUE_MODEL_ID,
  LOCAL_EMBEDDING_DIMENSIONS
} from '@shared/data/presets/localEmbedding'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import { parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({
  aiEmbedManyMock: vi.fn(),
  embeddingEmbedMock: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiService: {
      embedMany: mocks.aiEmbedManyMock
    },
    EmbeddingInferenceService: {
      embed: mocks.embeddingEmbedMock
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
    mocks.aiEmbedManyMock.mockImplementation(async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => [0.1, 0.2, 0.3])
    }))
    mocks.embeddingEmbedMock.mockImplementation(async (bundleId: string, texts: string[]) =>
      texts.map(() => new Array(bundleId === 'harrier-oss-v1-270m' ? 640 : LOCAL_EMBEDDING_DIMENSIONS).fill(0.1))
    )
  })

  /** Routes through the real local-embedding provider, as AiService resolves it for local-embedding bases. */
  function routeThroughLocalEmbeddingProvider() {
    mocks.aiEmbedManyMock.mockImplementation(
      async ({
        uniqueModelId,
        values,
        requestOptions
      }: {
        uniqueModelId: string
        values: string[]
        requestOptions?: { signal?: AbortSignal }
      }) => {
        const { providerId, modelId } = parseUniqueModelId(uniqueModelId as UniqueModelId)
        if (providerId !== 'local-embedding') throw new Error(`unexpected provider ${providerId}`)
        const model = createLocalEmbeddingProvider().embeddingModel(modelId)
        const { embeddings } = await model.doEmbed({ values, abortSignal: requestOptions?.signal })
        return { embeddings }
      }
    )
  }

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

  it('routes a Harrier base through the local provider to the Harrier bundle and accepts 640-dim vectors', async () => {
    routeThroughLocalEmbeddingProvider()

    const vectors = await embedKnowledgeTexts(
      createBase({ embeddingModelId: HARRIER_EMBEDDING_UNIQUE_MODEL_ID, dimensions: HARRIER_EMBEDDING_DIMENSIONS }),
      ['first', 'second']
    )

    expect(mocks.embeddingEmbedMock).toHaveBeenCalledWith('harrier-oss-v1-270m', ['first', 'second'], undefined)
    expect(vectors).toHaveLength(2)
    for (const vector of vectors) expect(vector).toHaveLength(HARRIER_EMBEDDING_DIMENSIONS)
  })

  it('rejects Qwen-width vectors returned for a Harrier base', async () => {
    routeThroughLocalEmbeddingProvider()
    mocks.embeddingEmbedMock.mockResolvedValueOnce([new Array(LOCAL_EMBEDDING_DIMENSIONS).fill(0.1)])

    await expect(
      embedKnowledgeTexts(
        createBase({ embeddingModelId: HARRIER_EMBEDDING_UNIQUE_MODEL_ID, dimensions: HARRIER_EMBEDDING_DIMENSIONS }),
        ['first']
      )
    ).rejects.toThrow(
      `Embedding model returned vector width ${LOCAL_EMBEDDING_DIMENSIONS}, expected ${HARRIER_EMBEDDING_DIMENSIONS}`
    )
  })

  it('propagates an embedding worker failure for a Harrier base', async () => {
    routeThroughLocalEmbeddingProvider()
    mocks.embeddingEmbedMock.mockRejectedValueOnce(new Error('embedding worker exited'))

    await expect(
      embedKnowledgeTexts(
        createBase({ embeddingModelId: HARRIER_EMBEDDING_UNIQUE_MODEL_ID, dimensions: HARRIER_EMBEDDING_DIMENSIONS }),
        ['first']
      )
    ).rejects.toThrow('embedding worker exited')
  })
})
