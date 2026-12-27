import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, RetryError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import type * as AiCore from '@cherrystudio/ai-core'
import { makeModel } from '@main/ai/__tests__/fixtures/model'
import { makeProvider } from '@main/ai/__tests__/fixtures/provider'
import { drainTrailingDispatch } from '@main/core/job/__tests__/_helpers'
import { createUniqueModelId, ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import type * as Embed from '../../pipeline/indexing/embed'
import {
  createBase,
  createIndexDocumentsJobHandler,
  embedKnowledgeTextsMock,
  knowledgeBaseGetByIdMock,
  knowledgeItemUpdateStatusMock,
  knowledgeLockManager,
  loadKnowledgeItemDocumentsMock,
  rebuildMaterialMock
} from './jobHandlerTestUtils'

const { fetchEmbedding, getModel } = vi.hoisted(() => ({ fetchEmbedding: vi.fn(), getModel: vi.fn() }))
vi.mock('@main/data/services/ModelService', () => ({ modelService: { getByKey: getModel } }))
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: (id: string) =>
      makeProvider({
        id,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]: { baseUrl: 'https://fixture.invalid/v1' }
        }
      }),
    resolveApiKey: () => ({ value: 'test', apiKeySelection: { attribution: 'unknown' } })
  }
}))

// Exercise the SDK's HTTP error conversion, isolating job retries from internal SDK retries.
vi.mock('@cherrystudio/ai-core', async (importOriginal) => ({
  ...(await importOriginal<typeof AiCore>()),
  embedMany: (_id: string, _settings: unknown, { model, values }: { model: string; values: string[] }) =>
    createOpenAICompatible({ name: 'fixture', baseURL: 'https://fixture.invalid/v1', fetch: fetchEmbedding })
      .embeddingModel(model)
      .doEmbed({ values })
}))

vi.doMock('@logger', () => ({ loggerService: mockMainLoggerService }))
const { AiService } = await import('@main/ai/AiService')
const { BaseService } = await import('@main/core/lifecycle/BaseService')
const { SchedulerService } = await import('@main/core/scheduler/SchedulerService')
const { JobManager } = await import('@main/core/job/JobManager')
const { embedKnowledgeTexts } = await vi.importActual<typeof Embed>('../../pipeline/indexing/embed')

describe('scheduled knowledge embeddings', () => {
  setupTestDatabase()

  it.each([
    ['qwen/qwen3-reranker-8b', [MODEL_CAPABILITY.RERANK], 0],
    ['chat-only', [], 0],
    ['missing', [MODEL_CAPABILITY.EMBEDDING], 400],
    ['wrapped', [MODEL_CAPABILITY.EMBEDDING], 'wrapped'],
    ['unavailable', [MODEL_CAPABILITY.EMBEDDING], 503],
    ['working', [MODEL_CAPABILITY.EMBEDDING], 200]
  ] as const)(
    'indexes ten chunks with %s',
    async (modelId, capabilities, response) => {
      BaseService.resetInstances()
      const scheduler = new SchedulerService()
      const manager = new JobManager()
      MockApplicationUtils.setService('SchedulerService', scheduler)
      MockApplicationUtils.setService('JobManager', manager)
      MockApplicationUtils.setService('AiService', new AiService())
      const handler = createIndexDocumentsJobHandler(knowledgeLockManager as never)
      const execute = vi.spyOn(handler, 'execute')
      manager.registerHandler('knowledge.index-documents', handler)
      const id = createUniqueModelId('cherryin', modelId)
      knowledgeBaseGetByIdMock.mockReturnValue(createBase({ embeddingModelId: id }))
      getModel.mockReturnValue(
        makeModel({
          id,
          providerId: 'cherryin',
          apiModelId: modelId,
          endpointTypes: response === 0 && capabilities.length ? [ENDPOINT_TYPE.JINA_RERANK] : undefined,
          capabilities: [...capabilities]
        })
      )
      const texts = Array.from({ length: 10 }, (_, i) => `chunk ${i}`)
      loadKnowledgeItemDocumentsMock.mockResolvedValue(texts.map((text) => ({ text, metadata: { source: 'note-1' } })))
      embedKnowledgeTextsMock.mockImplementation(embedKnowledgeTexts)
      fetchEmbedding.mockImplementation(async () => {
        if (response === 'wrapped') {
          throw new RetryError({
            message: 'rejected',
            reason: 'errorNotRetryable',
            errors: [503, 400].map(
              (statusCode) =>
                new APICallError({
                  url: 'https://fixture.invalid/v1/embeddings',
                  requestBodyValues: {},
                  message: 'rejected',
                  statusCode
                })
            )
          })
        }
        return response === 200
          ? Response.json({ data: texts.map(() => ({ embedding: [1, 2, 3] })), usage: { prompt_tokens: 10 } })
          : Response.json({ error: { message: 'model does not exist' } }, { status: response || 400 })
      })
      await scheduler._doInit()
      await manager._doInit()
      try {
        const result = await manager.enqueue('knowledge.index-documents', { baseId: 'kb-1', itemId: 'note-1' }).finished
        const attempts = response === 503 ? 3 : 1
        expect(fetchEmbedding, result.error?.message).toHaveBeenCalledTimes(response === 0 ? 0 : attempts)
        expect(execute).toHaveBeenCalledTimes(attempts)
        expect(getModel).toHaveBeenCalledWith('cherryin', modelId)
        if (response !== 0) {
          const [url, request] = fetchEmbedding.mock.calls[0]
          expect(String(url)).toBe('https://fixture.invalid/v1/embeddings')
          expect(JSON.parse(request.body)).toMatchObject({ model: modelId, input: texts })
        }
        expect(embedKnowledgeTextsMock.mock.calls[0][1]).toEqual(texts)
        expect(result).toMatchObject({ attempt: attempts - 1, maxAttempts: 3 })
        if (response === 200) {
          expect(result.status).toBe('completed')
          expect(knowledgeItemUpdateStatusMock).toHaveBeenLastCalledWith('note-1', 'completed')
          expect(rebuildMaterialMock).toHaveBeenCalledTimes(1)
          expect(rebuildMaterialMock.mock.calls[0][1].embeddings).toHaveLength(10)
        } else {
          expect(result).toMatchObject({ status: 'failed', error: { retryable: response === 503 } })
          if (response === 400) expect(result.error?.message).toContain('model does not exist')
          if (response === 0) {
            expect(result.error?.message).toBe(`Model '${modelId}' on provider 'cherryin' does not support embeddings`)
          }
          expect(knowledgeItemUpdateStatusMock).toHaveBeenLastCalledWith('note-1', 'failed', {
            error: result.error?.message
          })
          expect(rebuildMaterialMock).not.toHaveBeenCalled()
        }
      } finally {
        await drainTrailingDispatch(manager)
        await manager._doStop()
        await scheduler._doStop()
        MockApplicationUtils.resetServices()
      }
    },
    10000
  )
})
