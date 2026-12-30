/**
 * API Handlers Index
 *
 * Combines all domain-specific handlers into a unified apiHandlers object.
 * TypeScript will error if any endpoint from ApiSchemas is missing.
 *
 * Handler files are organized by domain:
 * - topics.ts - Topic API handlers
 * - messages.ts - Message API handlers
 * - models.ts - Model API handlers
 * - providers.ts - Provider API handlers
 * - translate.ts - Translate API handlers
 */
import type { ApiImplementation } from '@shared/data/api/types'

import { agentChannelHandlers } from './agentChannels'
import { agentHandlers } from './agents'
import { agentSessionMessageHandlers } from './agentSessionMessages'
import { agentSessionHandlers } from './agentSessions'
import { agentWorkspaceHandlers } from './agentWorkspaces'
import { aiUsageRecordHandlers } from './aiUsageRecords'
import { apiGatewayPairedDeviceHandlers } from './apiGatewayPairedDevices'
import { archiveHandlers } from './archives'
import { artifactHandlers } from './artifacts'
import { assistantHandlers } from './assistants'
import { browserVisitHandlers } from './browserVisits'
import { diagnosticReportHandlers } from './diagnosticReports'
import { fileHandlers } from './files'
import { groupHandlers } from './groups'
import { jobHandlers } from './jobs'
import { knowledgeHandlers } from './knowledges'
import { mcpAutomationHandlers } from './mcpAutomations'
import { mcpServerHandlers } from './mcpServers'
import { messageHandlers } from './messages'
import { miniAppHandlers } from './miniApps'
import { modelHandlers } from './models'
import { noteHandlers } from './notes'
import { notificationHandlers } from './notifications'
import { paintingHandlers } from './paintings'
import { paScheduleHandlers } from './paSchedules'
import { personalAssistantHandlers } from './personalAssistant'
import { pinHandlers } from './pins'
import { promptHandlers } from './prompts'
import { providerHandlers } from './providers'
import { searchHandlers } from './search'
import { skillHandlers } from './skills'
import { tagHandlers } from './tags'
import { topicHandlers } from './topics'
import { translateHandlers } from './translate'

/**
 * Complete API handlers implementation
 * Must implement every path+method combination from ApiSchemas
 *
 * Handlers are spread from individual domain modules for maintainability.
 * TypeScript ensures exhaustive coverage - missing handlers cause compile errors.
 */
export const apiHandlers: ApiImplementation = {
  ...apiGatewayPairedDeviceHandlers,
  ...agentHandlers,
  ...artifactHandlers,
  ...archiveHandlers,
  ...assistantHandlers,
  ...agentChannelHandlers,
  ...browserVisitHandlers,
  ...diagnosticReportHandlers,
  ...topicHandlers,
  ...messageHandlers,
  ...fileHandlers,
  ...modelHandlers,
  ...paintingHandlers,
  ...providerHandlers,
  ...agentSessionHandlers,
  ...agentSessionMessageHandlers,
  ...skillHandlers,
  ...knowledgeHandlers,
  ...translateHandlers,
  ...mcpServerHandlers,
  ...mcpAutomationHandlers,
  ...miniAppHandlers,
  ...noteHandlers,
  ...notificationHandlers,
  ...tagHandlers,
  ...groupHandlers,
  ...personalAssistantHandlers,
  ...paScheduleHandlers,
  ...pinHandlers,
  ...promptHandlers,
  ...agentWorkspaceHandlers,
  ...jobHandlers,
  ...searchHandlers,
  ...aiUsageRecordHandlers
}
