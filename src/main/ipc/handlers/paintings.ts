import { generatePainting } from '@main/services/paintingGeneration'
import type { paintingsRequestSchemas } from '@shared/ipc/schemas/paintings'
import type { IpcHandlersFor } from '@shared/ipc/types'

import { exposeAiError } from '../exposeAiError'

export const paintingsHandlers: IpcHandlersFor<typeof paintingsRequestSchemas> = {
  'paintings.generate': ({ paintingId, requestId, payload }) =>
    exposeAiError('paintings.generate', () => generatePainting(paintingId, requestId, payload))
}
