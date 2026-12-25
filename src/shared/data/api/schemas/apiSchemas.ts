/**
 * Schema Index - Composes all domain schemas into unified ApiSchemas
 *
 * This file has ONE responsibility: compose domain schemas into ApiSchemas.
 *
 * Import conventions (see api/README.md for details):
 * - Infrastructure types: import directly from their module (types / paths / errors)
 * - Domain DTOs: import directly from schema files (e.g., '@shared/data/api/schemas/topics')
 *
 * @example
 * ```typescript
 * // Infrastructure types via direct module import
 * import type { ApiSchemas, DataRequest } from '@shared/data/api/types'
 *
 * // Domain DTOs directly from schema files
 * import type { Topic, CreateTopicDto } from '@shared/data/api/schemas/topics'
 * import type { Message, CreateMessageDto } from '@shared/data/api/schemas/messages'
 * import type { TranslateHistory, CreateTranslateHistoryDto } from '@shared/data/api/schemas/translate'
 * ```
 */
import type { AssertValidSchemas } from '../types'
import type { AgentChannelSchemas } from './agentChannels'
import type { AgentSchemas } from './agents'
import type { AgentSessionMessageSchemas } from './agentSessionMessages'
import type { AgentSessionSchemas } from './agentSessions'
import type { AgentWorkspaceSchemas } from './agentWorkspaces'
import type { AiUsageRecordSchemas } from './aiUsageRecords'
import type { ApiGatewayPairedDeviceSchemas } from './apiGatewayPairedDevices'
import type { ArchiveSchemas } from './archives'
import type { ArtifactSchemas } from './artifacts'
import type { AssistantSchemas } from './assistants'
import type { BrowserVisitSchemas } from './browserVisits'
import type { DiagnosticReportSchemas } from './diagnosticReports'
import type { FileSchemas } from './files'
import type { GroupSchemas } from './groups'
import type { JobSchemas } from './jobs'
import type { KnowledgeSchemas } from './knowledges'
import type { McpAutomationSchemas } from './mcpAutomations'
import type { McpServerSchemas } from './mcpServers'
import type { MessageSchemas } from './messages'
import type { MiniAppSchemas } from './miniApps'
import type { ModelSchemas } from './models'
import type { NoteSchemas } from './notes'
import type { NotificationSchemas } from './notifications'
import type { PaintingsSchemas } from './paintings'
import type { PaScheduleSchemas } from './paSchedules'
import type { PersonalAssistantSchemas } from './personalAssistant'
import type { PinSchemas } from './pins'
import type { PromptSchemas } from './prompts'
import type { ProviderSchemas } from './providers'
import type { SearchSchemas } from './search'
import type { SkillSchemas } from './skills'
import type { TagSchemas } from './tags'
import type { TopicSchemas } from './topics'
import type { TranslateSchemas } from './translate'

/**
 * Merged API Schemas - single source of truth for all API endpoints
 *
 * All domain schemas are composed here using intersection types.
 * AssertValidSchemas provides compile-time validation:
 * - Invalid HTTP methods become `never` type
 * - Missing `response` field causes type errors
 *
 * When adding a new domain:
 * 1. Create the schema file (e.g., topic.ts)
 * 2. Import and add to intersection below
 */
export type ApiSchemas = AssertValidSchemas<
  BrowserVisitSchemas &
    ApiGatewayPairedDeviceSchemas &
    TopicSchemas &
    MessageSchemas &
    ModelSchemas &
    ProviderSchemas &
    PaintingsSchemas &
    TranslateSchemas &
    FileSchemas &
    McpServerSchemas &
    McpAutomationSchemas &
    KnowledgeSchemas &
    MiniAppSchemas &
    NoteSchemas &
    NotificationSchemas &
    ArchiveSchemas &
    AssistantSchemas &
    TagSchemas &
    PromptSchemas &
    GroupSchemas &
    PersonalAssistantSchemas &
    PaScheduleSchemas &
    PinSchemas &
    AgentSchemas &
    ArtifactSchemas &
    SkillSchemas &
    AgentSessionMessageSchemas &
    AgentSessionSchemas &
    AgentWorkspaceSchemas &
    AgentChannelSchemas &
    JobSchemas &
    SearchSchemas &
    DiagnosticReportSchemas &
    AiUsageRecordSchemas
>
