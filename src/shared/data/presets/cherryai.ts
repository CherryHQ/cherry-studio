import { createUniqueModelId } from '@shared/data/types/model'

export const CHERRYAI_PROVIDER_ID = 'cherryai' as const
export const CHERRYAI_PROVIDER_NAME = 'CherryAI' as const
export const CHERRY_CLOUD_PROVIDER_ID = 'cherryai-subscription' as const
/** The virtual model a user selects for Cherry Cloud Auto; main routes each turn to a real model. */
export const CHERRY_CLOUD_AUTO_MODEL_ID = createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, 'auto')
export const CHERRYAI_DEFAULT_MODEL_ID = 'qwen' as const
export const CHERRYAI_DEFAULT_MODEL_NAME = 'Qwen' as const
export const CHERRYAI_DEFAULT_MODEL_GROUP = 'Qwen' as const
/** Input window the CherryAI endpoint enforces for the default model (from its overflow errors). */
export const CHERRYAI_DEFAULT_MODEL_CONTEXT_WINDOW = 262_144
export const CHERRY_CLOUD_MODEL_GROUP = 'Cherry Cloud' as const
export const CHERRYAI_API_BASE_URL = 'https://api.cherry-ai.com' as const
export const CHERRYAI_DEFAULT_UNIQUE_MODEL_ID = createUniqueModelId(CHERRYAI_PROVIDER_ID, CHERRYAI_DEFAULT_MODEL_ID)

export function isManagedCherryAiProviderId(providerId: string): boolean {
  return providerId === CHERRYAI_PROVIDER_ID
}

export function isManagedCherryProviderId(providerId: string): boolean {
  return isManagedCherryAiProviderId(providerId) || providerId === CHERRY_CLOUD_PROVIDER_ID
}

export function isManagedCherryAiDefaultModel(providerId: string, modelId: string): boolean {
  return providerId === CHERRYAI_PROVIDER_ID && modelId === CHERRYAI_DEFAULT_MODEL_ID
}

export function isManagedCherryCloudModel(providerId: string): boolean {
  return providerId === CHERRY_CLOUD_PROVIDER_ID
}
