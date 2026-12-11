import { copilotService } from '@main/services/CopilotService'
import type { copilotRequestSchemas } from '@shared/ipc/schemas/copilot'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const copilotHandlers: IpcHandlersFor<typeof copilotRequestSchemas> = {
  'copilot.get_auth_message': ({ headers }) => copilotService.getAuthMessage(headers),
  'copilot.get_copilot_token': ({ deviceCode, headers }) => copilotService.getCopilotToken(deviceCode, headers),
  'copilot.save_copilot_token': ({ accessToken }) => copilotService.saveCopilotToken(accessToken),
  'copilot.get_token': ({ headers }) => copilotService.getToken(headers),
  'copilot.logout': () => copilotService.logout(),
  'copilot.get_user': ({ accessToken }) => copilotService.getUser(accessToken)
}
