import { application } from '@application'
import type { commandRequestSchemas } from '@shared/ipc/schemas/command'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const commandHandlers: IpcHandlersFor<typeof commandRequestSchemas> = {
  'command.show_native_popup_menu': async ({ model, anchor }, { senderId }) =>
    application.get('CommandService').showNativePopupMenu(senderId, model, anchor)
}
