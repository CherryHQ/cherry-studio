import type { UpdatePaintingDto } from '@shared/data/api/schemas/paintings'
import { createUniqueModelId } from '@shared/data/types/model'

import type { PaintingData } from '../types/paintingData'
import { paintingFileIdsForPersistence } from './paintingDataToCreateDto'

export function paintingDataToUpdateDto(painting: PaintingData): UpdatePaintingDto {
  const rawModel = typeof painting.model === 'string' ? painting.model.trim() : ''
  return {
    providerId: painting.providerId,
    modelId: painting.providerId && rawModel ? createUniqueModelId(painting.providerId, rawModel) : undefined,
    prompt: painting.prompt,
    files: {
      output: paintingFileIdsForPersistence(painting.files),
      input: paintingFileIdsForPersistence(painting.inputFiles)
    }
  }
}
