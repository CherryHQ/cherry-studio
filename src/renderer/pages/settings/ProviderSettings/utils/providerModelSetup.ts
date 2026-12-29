import { serializeHealthCheckError } from '@renderer/utils/error'
import { classifyError, getErrorHttpStatus } from '@renderer/utils/errorClassifier'
import type { BulkUpdateModelsDto, CreateModelsDto } from '@shared/data/api/schemas/models'
import { MODELS_BATCH_MAX_ITEMS, MODELS_BULK_UPDATE_MAX_ITEMS } from '@shared/data/api/schemas/models'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isSensitiveKey, redactSecretLiterals } from '@shared/utils/redaction'

import { chunkArray } from './chunkArray'
import { resolveCreateModelEndpointTypes, toCreateModelDto } from './modelSync'

const SECRET_MASK = '••••'

interface PersistProviderModelsOptions {
  provider: Provider
  selectedModels: readonly Model[]
  localModels: readonly Model[]
  knownModels?: Iterable<Model>
  createModels: (models: CreateModelsDto) => Promise<Model[]>
  updateModels: (models: BulkUpdateModelsDto) => Promise<Model[]>
  onPersisted?: (models: Model[]) => void
}

export async function persistProviderModels({
  provider,
  selectedModels,
  localModels,
  knownModels = [],
  createModels,
  updateModels,
  onPersisted
}: PersistProviderModelsOptions): Promise<Model[]> {
  const uniqueSelectedModels = [...new Map(selectedModels.map((model) => [model.id, model])).values()]
  const persistedModels = new Map([...localModels, ...knownModels].map((model) => [model.id, model]))
  const modelsToRestore = uniqueSelectedModels
    .map((model) => persistedModels.get(model.id))
    .filter((model): model is Model => model != null && (!model.isEnabled || model.isHidden))

  for (const modelChunk of chunkArray(modelsToRestore, MODELS_BULK_UPDATE_MAX_ITEMS)) {
    const updatedModels = await updateModels(
      modelChunk.map((model) => ({
        uniqueModelId: model.id,
        patch: { isEnabled: true, isHidden: false }
      }))
    )
    const updatedModelsById = new Map(updatedModels.map((model) => [model.id, model]))
    const missingResult = modelChunk.find((model) => !updatedModelsById.has(model.id))
    if (missingResult) {
      throw new Error(`Updated model was not returned: ${missingResult.id}`)
    }
    for (const model of updatedModels) persistedModels.set(model.id, model)
    onPersisted?.(updatedModels)
  }

  const missingModels = uniqueSelectedModels.filter((model) => !persistedModels.has(model.id))
  for (const modelChunk of chunkArray(missingModels, MODELS_BATCH_MAX_ITEMS)) {
    const createdModels = await createModels(
      modelChunk.map((model) => toCreateModelDto(provider.id, model, resolveCreateModelEndpointTypes(provider, model)))
    )
    const createdModelsById = new Map(createdModels.map((model) => [model.id, model]))
    const missingResult = modelChunk.find((model) => !createdModelsById.has(model.id))
    if (missingResult) {
      throw new Error(`Created model was not returned: ${missingResult.id}`)
    }
    for (const model of createdModels) persistedModels.set(model.id, model)
    onPersisted?.(createdModels)
  }

  return uniqueSelectedModels.map((model) => persistedModels.get(model.id) as Model)
}

/** Shorter literals match ordinary text, so they cannot be masked reliably. */
export const MIN_MASKABLE_SECRET_LENGTH = 4

const AUTH_SCHEME_VALUE = /^\S+\s+(.+)$/s

/**
 * Every credential literal a provider request carries: the API keys plus the custom header values
 * (`extraHeaders` may still hold non-string values migrated from v1). Cookie-style `a=b; c=d` values
 * also yield their segments, and a `<scheme> <credential>` value yields the bare credential, which a
 * gateway may echo without its scheme. Header values too short to mask reliably are left out, because
 * most are descriptive and masking them would garble the message.
 */
export function providerRequestSecrets(apiKeys: Iterable<string>, extraHeaders: object | undefined): string[] {
  const headerValues = Object.entries(extraHeaders ?? {}).flatMap(([name, headerValue]) => {
    let value: string
    try {
      value = String(headerValue ?? '').trim()
    } catch {
      return []
    }
    const segments = value.split(';')
    const segmentValues = segments.flatMap((segment) => {
      const separator = segment.indexOf('=')
      return separator === -1 ? [] : [segment.slice(separator + 1)]
    })
    const credential =
      isSensitiveKey(name) || /^(?:Bearer|Basic|Token|Bot)\s/i.test(value)
        ? AUTH_SCHEME_VALUE.exec(value)?.[1]
        : undefined
    return [value, ...(segments.length > 1 ? segments : []), ...segmentValues, ...(credential ? [credential] : [])]
  })
  return [
    ...[...apiKeys].map((key) => key.trim()).filter(Boolean),
    ...headerValues.map((value) => value.trim()).filter((value) => value.length >= MIN_MASKABLE_SECRET_LENGTH)
  ]
}

/**
 * `diagnostic` is the serialized failure with every known key literal masked;
 * hand it, never the raw error, to error detail surfaces.
 */
export function getProviderSetupErrorDetails(error: unknown, secrets: Iterable<string>) {
  const serializedError = serializeHealthCheckError(error)
  const classification = classifyError(serializedError)
  const knownSecrets = [...secrets]
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_MASKABLE_SECRET_LENGTH)
  const diagnostic = redactSecretLiterals(serializedError, knownSecrets, SECRET_MASK)
  return {
    i18nKey: classification.category === 'unknown' ? null : classification.i18nKey,
    statusCode: getErrorHttpStatus(serializedError),
    diagnostic
  }
}
