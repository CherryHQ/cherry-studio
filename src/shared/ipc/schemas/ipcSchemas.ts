import type { RouteDef } from '../define'
import { agentRequestSchemas } from './agent'
import { type AiEventSchemas, aiRequestSchemas } from './ai'
import { type ApiGatewayEventSchemas, apiGatewayRequestSchemas } from './apiGateway'
import { type AppEventSchemas, appRequestSchemas } from './app'
import { assistantRequestSchemas } from './assistant'
import { type BackupEventSchemas, backupRequestSchemas } from './backup'
import { type BinaryEventSchemas, binaryRequestSchemas } from './binary'
import { type BrowserEventSchemas, browserRequestSchemas } from './browser'
import { type ChannelEventSchemas, channelRequestSchemas } from './channel'
import { type CherryCloudEventSchemas, cherryCloudRequestSchemas } from './cherryCloud'
import { cherryinRequestSchemas } from './cherryin'
import { citationRequestSchemas } from './citation'
import { codeCliRequestSchemas } from './codeCli'
import { type ComputerUseEventSchemas, computerUseRequestSchemas } from './computerUse'
import { conversationImportRequestSchemas } from './conversationImport'
import { deepSeekHarnessRequestSchemas } from './deepSeekHarness'
import { diagnosticsRequestSchemas } from './diagnostics'
import { doctorRequestSchemas } from './doctor'
import { doctorAgentRequestSchemas } from './doctorAgent'
import { exportRequestSchemas } from './export'
import { externalAppRequestSchemas } from './externalApp'
import { type FileEventSchemas, fileRequestSchemas } from './file'
import { type FileObservationEventSchemas, fileObservationRequestSchemas } from './fileObservation'
import { fileProcessingRequestSchemas } from './fileProcessing'
import { gitChangesRequestSchemas } from './gitChanges'
import { type GitWorktreeEventSchemas, gitWorktreeRequestSchemas } from './gitWorktree'
import { hermesDashboardRequestSchemas } from './hermesDashboard'
import { knowledgeRequestSchemas } from './knowledge'
import { localModelRequestSchemas } from './localModel'
import { type McpEventSchemas, mcpRequestSchemas } from './mcp'
import { type MiniAppEventSchemas, miniAppRequestSchemas } from './miniApp'
import { type NavigationEventSchemas, navigationRequestSchemas } from './navigation'
import { type NotificationEventSchemas, notificationRequestSchemas } from './notification'
import { oauthRequestSchemas } from './oauth'
import { openclawRequestSchemas } from './openclaw'
import { ovmsRequestSchemas } from './ovms'
import { pdfjsRequestSchemas } from './pdfjs'
import { printRequestSchemas } from './print'
import { profileRequestSchemas } from './profile'
import { providerRequestSchemas } from './provider'
import { proxyRequestSchemas } from './proxy'
import { type QuickAssistantEventSchemas, quickAssistantRequestSchemas } from './quickAssistant'
import { sandboxRequestSchemas } from './sandbox'
import { type ScreenshotEventSchemas, screenshotRequestSchemas } from './screenshot'
import { screenshotChatRequestSchemas, type ScreenshotChatEventSchemas } from './screenshotChat'
import { type SelectionEventSchemas, selectionRequestSchemas } from './selection'
import { skillRequestSchemas } from './skill'
import { type SystemEventSchemas, systemRequestSchemas } from './system'
import { type TabEventSchemas, tabRequestSchemas } from './tab'
import { toolResultRequestSchemas } from './toolResult'
import { type TranslateEventSchemas, translateRequestSchemas } from './translate'
import { trashRequestSchemas } from './trash'
import { type VoiceEventSchemas, voiceRequestSchemas } from './voice'
import { type WebSearchEventSchemas, webSearchRequestSchemas } from './webSearch'
import { type WebviewEventSchemas, webviewRequestSchemas } from './webview'
import { type WindowEventSchemas, windowRequestSchemas } from './window'

/**
 * Global request registry — the single source of truth the main router parses
 * against. Each migrated domain spreads its own `*RequestSchemas` object here.
 *
 * Renderer code MUST `import type` from this module so the zod schema *values*
 * never enter the renderer bundle (see ipc-overview.md, "zod across processes").
 */
export const ipcRequestSchemas = {
  ...aiRequestSchemas,
  ...agentRequestSchemas,
  ...voiceRequestSchemas,
  ...apiGatewayRequestSchemas,
  ...appRequestSchemas,
  ...backupRequestSchemas,
  ...binaryRequestSchemas,
  ...browserRequestSchemas,
  ...channelRequestSchemas,
  ...cherryinRequestSchemas,
  ...cherryCloudRequestSchemas,
  ...citationRequestSchemas,
  ...codeCliRequestSchemas,
  ...conversationImportRequestSchemas,
  ...computerUseRequestSchemas,
  ...deepSeekHarnessRequestSchemas,
  ...diagnosticsRequestSchemas,
  ...doctorRequestSchemas,
  ...doctorAgentRequestSchemas,
  ...exportRequestSchemas,
  ...externalAppRequestSchemas,
  ...hermesDashboardRequestSchemas,
  ...fileRequestSchemas,
  ...fileObservationRequestSchemas,
  ...fileProcessingRequestSchemas,
  ...gitChangesRequestSchemas,
  ...gitWorktreeRequestSchemas,
  ...knowledgeRequestSchemas,
  ...localModelRequestSchemas,
  ...mcpRequestSchemas,
  ...miniAppRequestSchemas,
  ...navigationRequestSchemas,
  ...notificationRequestSchemas,
  ...oauthRequestSchemas,
  ...openclawRequestSchemas,
  ...ovmsRequestSchemas,
  ...pdfjsRequestSchemas,
  ...printRequestSchemas,
  ...assistantRequestSchemas,
  ...profileRequestSchemas,
  ...proxyRequestSchemas,
  ...providerRequestSchemas,
  ...quickAssistantRequestSchemas,
  ...sandboxRequestSchemas,
  ...screenshotRequestSchemas,
  ...screenshotChatRequestSchemas,
  ...selectionRequestSchemas,
  ...skillRequestSchemas,
  ...systemRequestSchemas,
  ...tabRequestSchemas,
  ...translateRequestSchemas,
  ...toolResultRequestSchemas,
  ...trashRequestSchemas,
  ...webSearchRequestSchemas,
  ...webviewRequestSchemas,
  ...windowRequestSchemas
} satisfies Record<string, RouteDef>

export type IpcRequestSchemas = typeof ipcRequestSchemas
/** Union of all declared request routes. */
export type IpcRoute = keyof IpcRequestSchemas

/**
 * Global event registry (pure types — main is the TCB that constructs events, so
 * the renderer trusts them and never re-parses). Each migrated domain intersects
 * its own `*EventSchemas` type here.
 */
export type IpcEventSchemas = AiEventSchemas &
  ApiGatewayEventSchemas &
  AppEventSchemas &
  BackupEventSchemas &
  BinaryEventSchemas &
  BrowserEventSchemas &
  ChannelEventSchemas &
  CherryCloudEventSchemas &
  ComputerUseEventSchemas &
  FileEventSchemas &
  FileObservationEventSchemas &
  GitWorktreeEventSchemas &
  McpEventSchemas &
  MiniAppEventSchemas &
  NavigationEventSchemas &
  NotificationEventSchemas &
  QuickAssistantEventSchemas &
  ScreenshotEventSchemas &
  ScreenshotChatEventSchemas &
  SelectionEventSchemas &
  SystemEventSchemas &
  TabEventSchemas &
  TranslateEventSchemas &
  VoiceEventSchemas &
  WebSearchEventSchemas &
  WebviewEventSchemas &
  WindowEventSchemas
/** Union of all declared event names. */
export type IpcEventName = keyof IpcEventSchemas
