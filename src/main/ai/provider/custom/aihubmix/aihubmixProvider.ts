import {
  AIHUBMIX_PROVIDER_NAME,
  type AihubmixProvider,
  type AihubmixProviderSettings,
  createAihubmix as createPortableAihubmix
} from '@cherrystudio/model-runtime/providers'

import { createAihubmixImageModel } from './aihubmixImageModel'

export { AIHUBMIX_PROVIDER_NAME, type AihubmixProvider, type AihubmixProviderSettings }

export function createAihubmix(options: AihubmixProviderSettings = {}): AihubmixProvider {
  return createPortableAihubmix({
    ...options,
    createImageModel: options.createImageModel ?? createAihubmixImageModel
  })
}
