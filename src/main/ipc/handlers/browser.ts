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
  'browser.pane.attach': async ({ sessionId, scope, webviewId, pageId }, { senderId }) =>
    application
      .get('BrowserSessionService')
      [scope === 'topic' ? 'topicBrowser' : 'agentBrowser'].attach(sessionId, webviewId, senderId, pageId),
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
      [scope === 'topic' ? 'topicBrowser' : 'agentBrowser'].detach(sessionId, tabId, senderId),
  'browser.security.get': async ({ webviewId }) => application.get('BrowserSessionService').getSecurityState(webviewId),
  'browser.security.show_certificate': async ({ webviewId }) => ({
    shown: application.get('BrowserSessionService').showCertificateViewer(webviewId)
  }),
  'browser.site_data.get': async ({ webviewId }) => application.get('BrowserSessionService').getSiteData(webviewId),
  'browser.site_data.clear': async ({ webviewId }) => application.get('BrowserSessionService').clearSiteData(webviewId),
  'browser.permissions.get': async ({ webviewId }) =>
    application.get('BrowserSessionService').getSitePermissions(webviewId),
  'browser.permissions.set': async ({ webviewId, permission, decision }) =>
    application.get('BrowserSessionService').setSitePermission(webviewId, permission, decision),
  'browser.permissions.reset': async ({ webviewId }) =>
    application.get('BrowserSessionService').resetSitePermissions(webviewId),
  'browser.permissions.respond': async ({ requestId, decision }) => ({
    handled: application.get('BrowserSessionService').respondToPermissionPrompt(requestId, decision)
  }),
  'browser.permissions.pending': async ({ webviewId }) =>
    application.get('BrowserSessionService').getPendingPermissionPrompts(webviewId),
  'browser.downloads.approvals.list': async (_input, { senderId }) =>
    application.get('BrowserSessionService').listPendingDownloadApprovals(senderId),
  'browser.downloads.approvals.respond': async ({ approvalId, approved }, { senderId }) => ({
    handled: application.get('BrowserSessionService').respondToDownloadApproval(approvalId, approved, senderId)
  }),
  'browser.downloads.list': async ({ webviewId }) => application.get('BrowserSessionService').listDownloads(webviewId),
  'browser.downloads.cancel': async ({ downloadId }) => ({
    cancelled: application.get('BrowserSessionService').cancelDownload(downloadId)
  }),
  'browser.downloads.open': async ({ downloadId }) => ({
    opened: await application.get('BrowserSessionService').openDownload(downloadId)
  }),
  'browser.downloads.show_in_folder': async ({ downloadId }) => ({
    shown: application.get('BrowserSessionService').showDownloadInFolder(downloadId)
  }),
  'browser.downloads.clear': async () => ({
    cleared: application.get('BrowserSessionService').clearCompletedDownloads()
  }),
  'browser.history.autocomplete': async ({ prefix, limit }) =>
    application.get('BrowserSessionService').autocompleteHistory(prefix, limit)
}
