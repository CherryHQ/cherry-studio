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
  function makeProviderError(statusCode: number, message: string) {
    return new IpcError(aiErrorCodes.AI_REQUEST_FAILED, message, {
      name: 'AI_APICallError',
      message,
      stack: null,
      statusCode,
      responseBody: null,
      data: null
    })
  }

  it.each([
    ['Access denied for sk-existing', 'HTTP 403: Access denied for ••••'],
    ['HTTP 403: Access denied', 'HTTP 403: Access denied'],
    ['', 'HTTP 403']
  ])('formats a structured HTTP 403 with message %j', (message, expectedSummary) => {
    const error = makeProviderError(403, message)

    expect(getProviderSetupErrorDetails(error, ['sk-existing'])).toMatchObject({
      i18nKey: 'error.diagnosis.permission',
      summary: expectedSummary
    })
  })

  it('keeps the structured HTTP status when the upstream prefix differs', () => {
    const error = makeProviderError(502, 'HTTP 429: upstream rate limit')

    expect(getProviderSetupErrorDetails(error, []).summary).toBe('HTTP 502: HTTP 429: upstream rate limit')
  })

  it('preserves the status and detail when a header value is shorter than four characters', () => {
    const error = makeProviderError(502, 'Gateway failed after 2 attempts')

    expect(getProviderSetupErrorDetails(error, [' 2 ']).summary).toBe('HTTP 502: Gateway failed after 2 attempts')
  })

  it('preserves the status when a header value overlaps the composed HTTP prefix', () => {
    const error = makeProviderError(502, 'Gateway was rejected')

    expect(getProviderSetupErrorDetails(error, ['502: Gateway']).summary).toBe('HTTP 502: Gateway was rejected')
  })

  it('drops detail when the renderer cuts through an echoed saved key', () => {
    const error = makeProviderError(403, `${'Access denied. '.padEnd(495, 'x')} sk-existing`)

    const { summary } = getProviderSetupErrorDetails(error, ['sk-existing'])
    expect(summary).not.toContain('sk-e')
    expect(summary).toBe('HTTP 403')
  })

  it('drops already-truncated IPC detail only when there is a mask value', () => {
    const error = makeProviderError(403, 'Access denied for sk-ex…')

    expect(getProviderSetupErrorDetails(error, []).summary).toBe('HTTP 403: Access denied for sk-ex…')
    expect(getProviderSetupErrorDetails(error, ['sk-existing']).summary).toBe('HTTP 403')
  })

  it('preserves the masked summary for a plain error without a structured status', () => {
    const error = new Error('Request rejected for sk-existing')

    expect(getProviderSetupErrorDetails(error, ['sk-existing']).summary).toBe('Request rejected for ••••')
  })
})
