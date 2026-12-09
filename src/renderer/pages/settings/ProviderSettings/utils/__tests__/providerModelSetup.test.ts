import { describe, expect, it, vi } from 'vitest'

import type { BulkUpdateModelsDto } from '@shared/data/api/schemas/models'
import { MODELS_BULK_UPDATE_MAX_ITEMS } from '@shared/data/api/schemas/models'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { getProviderSetupErrorDetails, persistProviderModels } from '../providerModelSetup'

function makeModel(index: number): Model {
  return {
    id: `openai::model-${index}`,
    providerId: 'openai',
    apiModelId: `model-${index}`,
    name: `Model ${index}`,
    capabilities: [],
    isEnabled: false,
    isHidden: true,
    supportsStreaming: true
  }
}

describe('persistProviderModels', () => {
  it('restores existing models within the bulk-update transport limit', async () => {
    const models = Array.from({ length: MODELS_BULK_UPDATE_MAX_ITEMS + 1 }, (_, index) => makeModel(index))
    const updateModels = vi.fn(async (items: BulkUpdateModelsDto) =>
      items.map(({ uniqueModelId }) => ({
        ...models.find((model) => model.id === uniqueModelId)!,
        isEnabled: true,
        isHidden: false
      }))
    )

    const persisted = await persistProviderModels({
      provider: { id: 'openai' } as Provider,
      selectedModels: models,
      localModels: models,
      createModels: vi.fn(async () => []),
      updateModels
    })

    expect(updateModels).toHaveBeenCalledTimes(2)
    expect(updateModels.mock.calls.map(([items]) => items.length)).toEqual([MODELS_BULK_UPDATE_MAX_ITEMS, 1])
    expect(persisted).toHaveLength(models.length)
    expect(persisted.every((model) => model.isEnabled && !model.isHidden)).toBe(true)
  })
})

describe('getProviderSetupErrorDetails', () => {
  it.each([
    ['Access denied for sk-existing', 'HTTP 403: Access denied for ••••'],
    ['HTTP 403: Access denied', 'HTTP 403: Access denied'],
    ['HTTP 401: Upstream unauthorized', 'HTTP 403: HTTP 401: Upstream unauthorized', 'error.diagnosis.auth'],
    ['', 'HTTP 403']
  ])(
    'formats a structured HTTP 403 with message %j',
    (message, expectedSummary, i18nKey = 'error.diagnosis.permission') => {
      const error = new IpcError(aiErrorCodes.AI_REQUEST_FAILED, message, {
        name: 'AI_APICallError',
        message,
        stack: null,
        statusCode: 403,
        responseBody: null,
        data: null
      })

      expect(getProviderSetupErrorDetails(error, ['sk-existing'])).toMatchObject({
        i18nKey,
        summary: expectedSummary
      })
    }
  )

  it('preserves the masked summary for a plain error without a structured status', () => {
    const error = new Error('Request rejected for sk-existing')

    expect(getProviderSetupErrorDetails(error, ['sk-existing']).summary).toBe('Request rejected for ••••')
  })
})
