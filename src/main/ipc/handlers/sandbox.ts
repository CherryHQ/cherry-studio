import { application } from '@application'
import type { sandboxRequestSchemas } from '@shared/ipc/schemas/sandbox'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const sandboxHandlers: IpcHandlersFor<typeof sandboxRequestSchemas> = {
  'sandbox.probe': async () => application.get('SandboxDiagnosticsService').probe(),
  'sandbox.run': async (input, { senderId }) => application.get('SandboxDiagnosticsService').run(input, senderId),
  'sandbox.diagnose': async (input, { senderId }) =>
    application.get('SandboxDiagnosticsService').diagnose(input, senderId),
  'sandbox.request': async (input, { senderId }) =>
    application.get('SandboxDiagnosticsService').request(input, senderId),
  'sandbox.stop': async (_, { senderId }) => application.get('SandboxDiagnosticsService').stopRun(senderId)
}
