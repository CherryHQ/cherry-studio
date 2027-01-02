import { application } from '@application'
import { loggerService } from '@logger'
import {
  acknowledgeMainWindowNavigation,
  isAllowedRoute,
  markMainRendererReadyForTabAttach,
  openRouteInMainWindow
} from '@main/services/mainWindowNavigation'
import type { navigationRequestSchemas } from '@shared/ipc/schemas/navigation'
import type { IpcHandlersFor } from '@shared/ipc/types'

const logger = loggerService.withContext('navigationHandlers')

export const navigationHandlers: IpcHandlersFor<typeof navigationRequestSchemas> = {
  'navigation.open_route_in_main': async ({ path }) => {
    if (!isAllowedRoute(path)) {
      logger.warn('Blocked navigation to disallowed route', { path })
      return
    }
    openRouteInMainWindow(path)
  },
  // The main renderer's mount effects have flushed: every useIpcOn listener is
  // registered for protocol dispatch.
  'navigation.protocol_dispatch_ready': async (_input, { senderId }) => {
    if (senderId) {
      application.get('ProtocolService').onMainRendererReady(senderId)
      markMainRendererReadyForTabAttach(senderId)
      application.get('RuntimeQuitConfirmationService').onMainRendererReady(senderId)
    }
  },
  'navigation.ack_open_route': async ({ requestId }, { senderId }) => {
    if (senderId) acknowledgeMainWindowNavigation(senderId, requestId)
  },
  'navigation.focus_or_open_conversation': async ({ target, title, draft, messageId }, { senderId }) => {
    await application.get('ConversationNavigationService').focusOrOpen(target, title, senderId, draft, messageId)
  },
  'navigation.focus_existing_conversation': async ({ requestId, target, title, messageId }, { senderId }) =>
    application.get('ConversationNavigationService').focusExisting(target, title, messageId, senderId, requestId),
  'navigation.cancel_focus_existing_conversation': async ({ requestId }, { senderId }) => {
    application.get('ConversationNavigationService').cancelFocusExisting(requestId, senderId)
  },
  'navigation.report_conversation_ownership': async ({ requestId, ownsTarget }, { senderId }) => {
    if (!senderId) return
    application.get('ConversationNavigationService').reportOwnership(requestId, senderId, ownsTarget)
  }
}
