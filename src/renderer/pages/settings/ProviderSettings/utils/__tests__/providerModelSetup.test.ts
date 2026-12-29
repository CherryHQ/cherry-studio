import { describe, expect, it, vi } from 'vitest'

import type { BulkUpdateModelsDto } from '@shared/data/api/schemas/models'
import { MODELS_BULK_UPDATE_MAX_ITEMS } from '@shared/data/api/schemas/models'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { getProviderSetupErrorDetails, persistProviderModels, providerRequestSecrets } from '../providerModelSetup'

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

  it('masks a saved key in the diagnostic while keeping its HTTP status and diagnosis', () => {
    const { i18nKey, diagnostic } = getProviderSetupErrorDetails(
      makeProviderError(403, 'Access denied for sk-existing'),
      ['sk-existing']
    )

    expect(i18nKey).toBe('error.diagnosis.permission')
    expect(diagnostic).toMatchObject({ statusCode: 403 })
    expect(JSON.stringify(diagnostic)).not.toContain('sk-existing')
    expect(diagnostic.message).toContain('Access denied for')
  })

  it('preserves the detail when a header value is shorter than four characters', () => {
    const { diagnostic } = getProviderSetupErrorDetails(makeProviderError(502, 'Gateway failed after 2 attempts'), [
      ' 2 '
    ])

    expect(diagnostic.message).toBe('Gateway failed after 2 attempts')
  })

  it('masks the start of a saved key left by the 500-character cut', () => {
    const key = 'gwk9fQ2mZ7xR4tL8vB1nC6hJ3pD5sW0y'
    const cutError = makeProviderError(403, `${`Access denied. ${'x'.repeat(470)} ${key}`.slice(0, 500)}…`)

    const { diagnostic } = getProviderSetupErrorDetails(cutError, [key])

    expect(diagnostic.message).toMatch(/^Access denied\. x+ [^ ]+…$/)
    expect(JSON.stringify(diagnostic)).not.toContain('gwk9')
  })

  it('masks a saved key in a plain error without a structured status', () => {
    const { diagnostic } = getProviderSetupErrorDetails(new Error('Request rejected for sk-existing'), ['sk-existing'])

    expect(diagnostic.message).toContain('Request rejected for')
    expect(diagnostic.message).not.toContain('sk-existing')
  })
})

describe('providerRequestSecrets', () => {
  it('leaves out header values too short to mask, so they cannot garble the error text', () => {
    const secrets = providerRequestSecrets(['k1'], { Cookie: 'session=private-id; lang=en', 'X-Version': '2' })

    expect(secrets).toContain('private-id')
    // A short API key stays listed: it is always a secret, unlike a descriptive header value.
    expect(secrets).toContain('k1')
    expect(secrets).not.toContain('en')
    expect(secrets).not.toContain('2')
  })
})
