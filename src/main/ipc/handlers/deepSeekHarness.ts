import { application } from '@application'
import type { deepSeekHarnessRequestSchemas } from '@shared/ipc/schemas/deepSeekHarness'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const deepSeekHarnessHandlers: IpcHandlersFor<typeof deepSeekHarnessRequestSchemas> = {
  'deepseek_harness.start': async (input) => {
    try {
      return await application.get('DeepSeekHarnessService').start(input)
    } catch (error) {
      return { success: false, message: error instanceof Error ? error.message : 'Unknown error' }
    }
  },
  'deepseek_harness.apply_model': async (input) => {
    await application.get('DeepSeekHarnessService').applyModel(input)
    return { success: true }
  },
  'deepseek_harness.select_gateway_model': ({ uniqueModelId }) =>
    application.get('DeepSeekHarnessService').selectGatewayModel(uniqueModelId),
  'deepseek_harness.stop': async () => {
    try {
      await application.get('DeepSeekHarnessService').stop()
      return { success: true }
    } catch (error) {
      return { success: false, message: error instanceof Error ? error.message : 'Unknown error' }
    }
  },
  'deepseek_harness.plugin.list': () => application.get('DeepSeekHarnessService').listPlugins(),
  'deepseek_harness.plugin.sync': ({ names }) => application.get('DeepSeekHarnessService').syncPlugins(names)
}
