import type { IpcRequestSchemas } from '@shared/ipc/schemas/ipcSchemas'
import type { IpcHandlersFor } from '@shared/ipc/types'

import { aesHandlers } from './aes'
import { agentHandlers } from './agent'
import { aiHandlers } from './ai'
import { analyticsHandlers } from './analytics'
import { apiGatewayHandlers } from './apiGateway'
import { appHandlers } from './app'
import { assistantHandlers } from './assistant'
import { backupHandlers } from './backup'
import { binaryHandlers } from './binary'
import { browserHandlers } from './browser'
import { channelHandlers } from './channel'
import { cherryCloudHandlers } from './cherryCloud'
import { cherryinHandlers } from './cherryin'
import { citationHandlers } from './citation'
import { codeCliHandlers } from './codeCli'
import { commandHandlers } from './command'
import { computerUseHandlers } from './computerUse'
import { conversationImportHandlers } from './conversationImport'
import { copilotHandlers } from './copilot'
import { deepSeekHarnessHandlers } from './deepSeekHarness'
import { diagnosticsHandlers } from './diagnostics'
import { doctorHandlers } from './doctor'
import { doctorAgentHandlers } from './doctorAgent'
import { exportHandlers } from './export'
import { externalAppHandlers } from './externalApp'
import { fileHandlers } from './file'
import { fileObservationHandlers } from './fileObservation'
import { fileProcessingHandlers } from './fileProcessing'
import { hermesDashboardHandlers } from './hermesDashboard'
import { knowledgeHandlers } from './knowledge'
import { localModelHandlers } from './localModel'
import { mcpHandlers } from './mcp'
import { miniAppHandlers } from './miniApp'
import { navigationHandlers } from './navigation'
import { notificationHandlers } from './notification'
import { nutstoreHandlers } from './nutstore'
import { oauthHandlers } from './oauth'
import { openclawHandlers } from './openclaw'
import { ovmsHandlers } from './ovms'
import { pdfjsHandlers } from './pdfjs'
import { pluginHandlers } from './plugin'
import { preferenceSyncHandlers } from './preferenceSync'
import { printHandlers } from './print'
import { profileHandlers } from './profile'
import { providerHandlers } from './provider'
import { proxyHandlers } from './proxy'
import { quickAssistantHandlers } from './quickAssistant'
import { redactionHandlers } from './redaction'
import { runtimeProvenanceHandlers } from './runtimeProvenance'
import { screenshotHandlers } from './screenshot'
import { screenshotChatHandlers } from './screenshotChat'
import { selectionHandlers } from './selection'
import { skillHandlers } from './skill'
import { systemHandlers } from './system'
import { tabHandlers } from './tab'
import { terminalHandlers } from './terminal'
import { toolResultHandlers } from './toolResult'
import { traceHandlers } from './trace'
import { translateHandlers } from './translate'
import { trashHandlers } from './trash'
import { vaultHandlers } from './vault'
import { voiceHandlers } from './voice'
import { webSearchHandlers } from './webSearch'
import { webviewHandlers } from './webview'
import { windowHandlers } from './window'

/**
 * Global request handler map — exactly one handler per declared route, exhaustive
 * and closed (enforced by the `IpcHandlersFor<IpcRequestSchemas>` annotation:
 * miss a route → compile error; add an undeclared one → compile error).
 *
 * Each migrated domain spreads its own `*Handlers` object here. This is the single
 * place that enumerates every main capability the renderer can reach — the audited
 * exposure surface.
 */
export const ipcHandlers: IpcHandlersFor<IpcRequestSchemas> = {
  ...aesHandlers,
  ...aiHandlers,
  ...agentHandlers,
  ...voiceHandlers,
  ...vaultHandlers,
  ...apiGatewayHandlers,
  ...analyticsHandlers,
  ...appHandlers,
  ...backupHandlers,
  ...binaryHandlers,
  ...browserHandlers,
  ...channelHandlers,
  ...cherryinHandlers,
  ...cherryCloudHandlers,
  ...preferenceSyncHandlers,
  ...citationHandlers,
  ...codeCliHandlers,
  ...commandHandlers,
  ...conversationImportHandlers,
  ...computerUseHandlers,
  ...copilotHandlers,
  ...deepSeekHarnessHandlers,
  ...diagnosticsHandlers,
  ...doctorHandlers,
  ...doctorAgentHandlers,
  ...exportHandlers,
  ...externalAppHandlers,
  ...fileHandlers,
  ...fileObservationHandlers,
  ...fileProcessingHandlers,
  ...hermesDashboardHandlers,
  ...knowledgeHandlers,
  ...localModelHandlers,
  ...mcpHandlers,
  ...miniAppHandlers,
  ...navigationHandlers,
  ...notificationHandlers,
  ...nutstoreHandlers,
  ...oauthHandlers,
  ...openclawHandlers,
  ...ovmsHandlers,
  ...pdfjsHandlers,
  ...pluginHandlers,
  ...printHandlers,
  ...assistantHandlers,
  ...profileHandlers,
  ...proxyHandlers,
  ...providerHandlers,
  ...quickAssistantHandlers,
  ...redactionHandlers,
  ...runtimeProvenanceHandlers,
  ...screenshotHandlers,
  ...screenshotChatHandlers,
  ...selectionHandlers,
  ...skillHandlers,
  ...systemHandlers,
  ...terminalHandlers,
  ...tabHandlers,
  ...translateHandlers,
  ...toolResultHandlers,
  ...traceHandlers,
  ...trashHandlers,
  ...webSearchHandlers,
  ...webviewHandlers,
  ...windowHandlers
}
