import type { CompoundIcon } from '@cherrystudio/ui/icons'
import type { Provider } from '@shared/data/types/provider'

import type { ModelDisplayTag, ModelDisplayTagSource, ModelTagVisibilityOptions } from './tags'

/** Per-model presentation overrides owned by the domain that defines the model. */
export interface ModelPresentationOverride {
  /** Overrides the resolved logo. */
  icon?: CompoundIcon
  /** Decides which display chips the model shows; replaces the capability-derived set. */
  displayTags?: (
    model: ModelDisplayTagSource,
    options?: ModelTagVisibilityOptions,
    provider?: Pick<Provider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>
  ) => ModelDisplayTag[]
}

const overrides = new Map<string, ModelPresentationOverride>()

export function registerModelPresentation(modelId: string, override: ModelPresentationOverride): void {
  overrides.set(modelId, override)
}

export function getModelPresentationOverride(modelId: string): ModelPresentationOverride | undefined {
  return overrides.get(modelId)
}

export function clearModelPresentationsForTest(): void {
  overrides.clear()
}
