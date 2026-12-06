import { application } from '@application'
import type { browserRequestSchemas } from '@shared/ipc/schemas/browser'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const browserHandlers: IpcHandlersFor<typeof browserRequestSchemas> = {
  'browser.input.focused': async ({ sessionId, scope, tabId, requestId, status }, { senderId }) =>
    application
      .get('BrowserSessionService')
      [scope === 'topic' ? 'topicBrowser' : 'agentBrowser'].inputFocused(sessionId, tabId, requestId, status, senderId),
  'browser.import.sources': async () => application.get('BrowserSessionService').listImportSources(),
  'browser.import.run': async (options, { senderId }) => {
    const window = senderId ? application.get('WindowManager').getWindow(senderId) : undefined
    if (!window) throw new Error('Browser import requires an app window')
    return application.get('BrowserSessionService').pickAndImport(options, window)
  },
  'browser.data.clear': async ({ kind }) => application.get('BrowserSessionService').clearData(kind),
  'browser.popout.open': async (input, { senderId }) =>
    application.get('BrowserSessionService').popout.open(input, senderId),
  'browser.popout.redock': async ({ focusSource }, { senderId }) =>
    application.get('BrowserSessionService').popout.redock(senderId, focusSource),
  'browser.popout.share': async (input, { senderId }) =>
    application.get('BrowserSessionService').popout.share(senderId, input),
  'browser.pane.attach': async (input, { senderId }) =>
    application.get('BrowserSessionService').attachPane(input, senderId),
  'browser.cursor.present': async ({ sessionId, scope, tabId, presented }, { senderId }) =>
    application
      .get('BrowserSessionService')
      [scope === 'topic' ? 'topicBrowser' : 'agentBrowser'].getCursor(sessionId, tabId, senderId)
      ?.setPresented(presented),
  'browser.cursor.arrive': async (arrival, { senderId }) =>
    application
      .get('BrowserSessionService')
      [arrival.scope === 'topic' ? 'topicBrowser' : 'agentBrowser'].getCursor(
        arrival.sessionId,
        arrival.tabId,
        senderId
      )
      ?.arrive(arrival),
  'browser.pane.detach': async ({ sessionId, scope, tabId }, { senderId }) =>
    application
      .get('BrowserSessionService')
      [scope === 'topic' ? 'topicBrowser' : 'agentBrowser'].detach(sessionId, tabId, senderId)
}
