import type { ImageModelV3 } from '@ai-sdk/provider'

import {
  createAihubmixImageModel as createPortableAihubmixImageModel,
  type CreateAihubmixImageModelOptions
} from '@cherrystudio/model-runtime/providers'
import { loggerService } from '@logger'
import { t } from '@main/i18n'

const defaultLogger = loggerService.withContext('AihubmixImageModel')

export type { CreateAihubmixImageModelOptions }

export function createAihubmixImageModel(modelId: string, opts: CreateAihubmixImageModelOptions): ImageModelV3 {
  return createPortableAihubmixImageModel(modelId, {
    ...opts,
    logger: opts.logger ?? defaultLogger,
    fallbackErrorMessage: opts.fallbackErrorMessage ?? t('paintings.generate_failed'),
    remixFallbackErrorMessage: opts.remixFallbackErrorMessage ?? t('paintings.image_mix_failed')
  })
}
