import { isEmpty, trim } from 'es-toolkit/compat'

import { validateApiHost } from '@renderer/utils/api'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { EndpointConfig, ImageEditDialect } from '@shared/data/types/provider'

export interface ProviderImageEndpointDraft {
  imageGenerationBaseUrl: string
  imageEditBaseUrl: string
  imageEditDialect: ImageEditDialect
}

export type ProviderImageEndpointDraftField = 'imageGenerationBaseUrl' | 'imageEditBaseUrl'

function setEndpointBaseUrl(
  endpointConfigs: Partial<Record<EndpointType, EndpointConfig>>,
  type: EndpointType,
  baseUrl: string
) {
  const value = trim(baseUrl)
  if (value) {
    endpointConfigs[type] = { ...endpointConfigs[type], baseUrl: value }
    return
  }

  const remainingConfig = { ...endpointConfigs[type] }
  delete remainingConfig.baseUrl
  if (isEmpty(remainingConfig)) {
    delete endpointConfigs[type]
  } else {
    endpointConfigs[type] = remainingConfig
  }
}

export function readProviderImageEndpointDraft(
  endpointConfigs: Partial<Record<EndpointType, EndpointConfig>> | undefined
): ProviderImageEndpointDraft {
  const imageGenerationBaseUrl = trim(endpointConfigs?.[ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]?.baseUrl ?? '')
  const imageEditBaseUrl = trim(endpointConfigs?.[ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]?.baseUrl ?? '')
  const imageEditDialect =
    endpointConfigs?.[ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]?.dialect?.imageEditDialect ?? 'openai-multipart'

  return {
    imageGenerationBaseUrl,
    imageEditBaseUrl,
    imageEditDialect
  }
}

function setImageEditDialect(
  endpointConfigs: Partial<Record<EndpointType, EndpointConfig>>,
  dialect: ImageEditDialect
) {
  const type = ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
  if (dialect === 'openai-multipart') {
    const remaining = { ...endpointConfigs[type] }
    if (!remaining) return
    const remainingDialect = { ...remaining.dialect }
    delete remainingDialect.imageEditDialect
    if (isEmpty(remainingDialect)) {
      delete remaining.dialect
    } else {
      remaining.dialect = remainingDialect
    }
    if (isEmpty(remaining)) {
      delete endpointConfigs[type]
    } else {
      endpointConfigs[type] = remaining
    }
    return
  }

  endpointConfigs[type] = {
    ...endpointConfigs[type],
    dialect: { ...endpointConfigs[type]?.dialect, imageEditDialect: dialect }
  }
}

export function mergeProviderImageEndpointDraft(
  existing: Partial<Record<EndpointType, EndpointConfig>> | undefined,
  draft: ProviderImageEndpointDraft
): Partial<Record<EndpointType, EndpointConfig>> {
  const endpointConfigs: Partial<Record<EndpointType, EndpointConfig>> = { ...existing }

  setEndpointBaseUrl(endpointConfigs, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, trim(draft.imageGenerationBaseUrl))
  setEndpointBaseUrl(endpointConfigs, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT, trim(draft.imageEditBaseUrl))
  setImageEditDialect(endpointConfigs, draft.imageEditDialect)

  return endpointConfigs
}

export function findInvalidProviderImageEndpointDraft(
  draft: ProviderImageEndpointDraft
): ProviderImageEndpointDraftField | null {
  const imageGenerationBaseUrl = trim(draft.imageGenerationBaseUrl)
  if (imageGenerationBaseUrl && !validateApiHost(imageGenerationBaseUrl)) {
    return 'imageGenerationBaseUrl'
  }

  const imageEditBaseUrl = trim(draft.imageEditBaseUrl)
  if (imageEditBaseUrl && !validateApiHost(imageEditBaseUrl)) {
    return 'imageEditBaseUrl'
  }

  return null
}
