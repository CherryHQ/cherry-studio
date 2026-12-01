import { application } from '@application'
import { paintingService } from '@data/services/PaintingService'
import type { AiImageRequest } from '@main/ai/AiService'
import { parseUniqueModelId } from '@shared/data/types/model'

/** The destination is checked before billing and again in the atomic delivery transaction. */
export async function generatePainting(
  paintingId: string,
  requestId: string,
  request: Omit<AiImageRequest, 'cleanupPolicy'> & Required<Pick<AiImageRequest, 'uniqueModelId'>>
) {
  const { providerId } = parseUniqueModelId(request.uniqueModelId)
  const expected = { providerId, modelId: request.uniqueModelId, prompt: request.prompt }
  paintingService.assertGenerationDestination(paintingId, expected)
  return application
    .get('AiService')
    .runImageRequest(requestId, { ...request, cleanupPolicy: 'delete_when_unreferenced' }, (result) => {
      paintingService.completeGeneration(
        paintingId,
        expected,
        result.files.map((file) => file.id)
      )
    })
}
