import * as z from 'zod'

import type { MenuAnchor, NativePopupMenuModel, NativePopupMenuResult } from '@shared/types/command'
import type { CommandId } from '@shared/utils/command'

import { defineRoute } from '../define'

/** Command IPC schemas — native popup menus built from renderer-resolved command items. */
export const commandRequestSchemas = {
  // The payload is validated in main (`nativePopupMenu`): command ids are checked against
  // the command registry, which a structural schema cannot express.
  'command.show_native_popup_menu': defineRoute({
    input: z.strictObject({
      model: z.custom<NativePopupMenuModel<CommandId>>(),
      anchor: z.custom<MenuAnchor>().optional()
    }),
    output: z.custom<NativePopupMenuResult<CommandId> | undefined>()
  })
}
