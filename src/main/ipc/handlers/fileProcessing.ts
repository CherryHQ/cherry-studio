import { application } from '@application'
import type { fileProcessingRequestSchemas } from '@shared/ipc/schemas/fileProcessing'
import type { IpcHandlersFor } from '@shared/ipc/types'

/**
 * Thin adapters for the file-processing request routes: each one translates a parsed
 * route call into a `FileProcessingService` method (business logic + resource lifecycle
 * stay in that service). These routes act on shared business data, not the caller's
 * window, so they ignore `IpcContext` — there is no `senderId` addressing here
 * (contrast window.ts).
 */
export const fileProcessingHandlers: IpcHandlersFor<typeof fileProcessingRequestSchemas> = {
  'file_processing.start_task': async (input) => (await application.get('FileProcessingService').startTask(input)).task,
  'file_processing.get_task': async ({ taskId }) => application.get('FileProcessingService').getTask(taskId),
  'file_processing.list_available_processors': async () =>
    application.get('FileProcessingService').listAvailableProcessors(),
  'file_processing.open_mineru.check_connectivity': async () =>
    application.get('FileProcessingService').checkOpenMineruConnectivity(),
  'file_processing.reset_processor_options': async ({ processorId }) =>
    application.get('FileProcessingService').resetProcessorOptions(processorId),
  'file_processing.set_processor_override': async ({ processorId, previous, next }) => ({
    applied: await application
      .get('FileProcessingService')
      .setProcessorOverride(processorId, previous as never, next as never)
  })
}
