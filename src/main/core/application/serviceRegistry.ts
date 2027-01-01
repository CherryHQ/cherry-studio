import { CacheService } from '@data/CacheService'
import { DataApiService } from '@data/DataApiService'
import { DbService } from '@data/db/DbService'
import { PreferenceService } from '@data/PreferenceService'
import { VaultService } from '@data/vault/VaultService'
import { AgentJobsService } from '@main/ai/agents/AgentJobsService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { ArtifactBackfillService } from '@main/ai/agents/ArtifactBackfillService'
import { AgentDelegationService } from '@main/ai/agentSession/AgentDelegationService'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { AgentTaskNotificationDispatchService } from '@main/ai/agentSession/AgentTaskNotificationDispatchService'
import { AgentTaskNotificationService } from '@main/ai/agentSession/AgentTaskNotificationService'
import { AgentImportService } from '@main/ai/agentSession/import/AgentImportService'
import { AiService } from '@main/ai/AiService'
import { ChannelManager } from '@main/ai/channels'
import { ComposerFollowupQueueService } from '@main/ai/ComposerFollowupQueueService'
import { InterpretationCaptionWindowService } from '@main/ai/interpretation/InterpretationCaptionWindowService'
import { InterpretationSessionService } from '@main/ai/interpretation/InterpretationSessionService'
import { InterpretationMicrophoneService } from '@main/ai/interpretation/microphone/InterpretationMicrophoneService'
import { InterpretationMicrophoneTestService } from '@main/ai/interpretation/microphone/InterpretationMicrophoneTestService'
import { InterpretationSpeechDetectionService } from '@main/ai/interpretation/microphone/InterpretationSpeechDetectionService'
import { InterpretationMinutesService } from '@main/ai/interpretation/minutes/InterpretationMinutesService'
import { InterpretationSpeakerService } from '@main/ai/interpretation/speakers/InterpretationSpeakerService'
import { SpokenTranslationService } from '@main/ai/interpretation/spokenTranslation/SpokenTranslationService'
import { InterpretationTranscriptService } from '@main/ai/interpretation/transcripts/InterpretationTranscriptService'
import { TtsInferenceService } from '@main/ai/localModel'
import { AsrInferenceService } from '@main/ai/localModel'
import { EmbeddingInferenceService } from '@main/ai/localModel'
import { LlmInferenceService } from '@main/ai/localModel'
import { LocalModelService } from '@main/ai/localModel'
import { OcrInferenceService } from '@main/ai/localModel'
import { RedactionInferenceService } from '@main/ai/localModel'
import { TranslationInferenceService } from '@main/ai/localModel'
import { DiarizationInferenceService } from '@main/ai/localModel'
import { McpEventSubscriptionService } from '@main/ai/mcp/events/McpEventSubscriptionService'
import { McpAppViewService } from '@main/ai/mcp/McpAppViewService'
import { McpCatalogService } from '@main/ai/mcp/McpCatalogService'
import { McpRuntimeService } from '@main/ai/mcp/McpRuntimeService'
import { McpTaskService } from '@main/ai/mcp/tasks/McpTaskService'
import { ClaudeCodeTraceBridgeService, NodeTraceService, TraceStorageService } from '@main/ai/observability'
import { RedactionRetentionService } from '@main/ai/redaction/RedactionRetentionService'
import {
  ClaudeCodeBinaryService,
  ClaudeCodeProcessManager,
  ClaudeCodeSessionStateService,
  ClaudeCodeWarmQueryManager
} from '@main/ai/runtime/claudeCode'
import { AiStreamManager } from '@main/ai/streamManager'
import { VoiceSessionService } from '@main/ai/voice/VoiceSessionService'
import { RuntimeActivityService } from '@main/core/application/RuntimeActivityService'
import { JobManager } from '@main/core/job/JobManager'
import type { ServiceConstructor } from '@main/core/lifecycle'
import { PowerService } from '@main/core/power/PowerService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import { UtilityProcessManager } from '@main/core/utilityProcess/UtilityProcessManager'
import { WindowManager } from '@main/core/window/WindowManager'
import { ApiGatewayService } from '@main/features/apiGateway/ApiGatewayService'
import { BrowserSessionService } from '@main/features/browser'
import { FileProcessingService, TesseractRuntimeService } from '@main/features/fileProcessing'
import { KnowledgeService, KnowledgeVectorStoreService } from '@main/features/knowledge'
import { MiniAppRuntimeService } from '@main/features/miniApp/runtime/MiniAppRuntimeService'
import { PluginManagerService, SkillSubscriptionService } from '@main/features/plugins'
import { IpcApiService } from '@main/ipc/IpcApiService'
import { AnalyticsService } from '@main/services/analytics/AnalyticsService'
import { AppMenuService } from '@main/services/AppMenuService'
import { AppService } from '@main/services/AppService'
import { AppUpdaterService } from '@main/services/AppUpdaterService'
import { AutoBackupService } from '@main/services/AutoBackupService'
import { AutomationReplService } from '@main/services/automation'
import { BinaryManager, PowerShellRuntimeService } from '@main/services/binaryManager'
import { CherryCloudNotificationService } from '@main/services/cherryCloud/CherryCloudNotificationService'
import { CherryCloudService } from '@main/services/cherryCloud/CherryCloudService'
import { CherryInModelSyncService } from '@main/services/CherryInModelSyncService'
import { CitationPreviewService } from '@main/services/CitationPreviewService'
import { CodeCliService, LocalAgentInstallService } from '@main/services/cliHost'
import { CodeBuddyWebUiService } from '@main/services/CodeBuddyWebUiService'
import { CommandService } from '@main/services/CommandService'
import { ComputerUseService } from '@main/services/ComputerUseService'
import { ConversationImportService } from '@main/services/conversationImport/ConversationImportService'
import { ConversationNavigationService } from '@main/services/ConversationNavigationService'
import { ConversationNotificationService } from '@main/services/ConversationNotificationService'
import { DeepSeekHarnessService } from '@main/services/deepSeekHarness'
import { DoctorAgentService, DoctorService } from '@main/services/diagnostics'
import { ErrorReportingService } from '@main/services/errorReporting'
import {
  DirectoryTreeManager,
  FileManager,
  FileIntakeService,
  FileEditService,
  FileObservationService,
  FileSaveStreamService
} from '@main/services/file'
import { HermesDashboardService } from '@main/services/HermesDashboardService'
import { LocalAgentWebUiService } from '@main/services/LocalAgentWebUiService'
import { LocalAgentAuthService, LocalAgentOverlayService } from '@main/services/localRuntime'
import { LogRetentionService } from '@main/services/LogRetentionService'
import { MainNetworkDevtoolsService } from '@main/services/mainNetworkDevtools'
import { MainWindowService } from '@main/services/MainWindowService'
import { MediaProtocolService } from '@main/services/mediaProtocol'
import { NetworkService } from '@main/services/network'
import { NotificationService } from '@main/services/NotificationService'
import { OAuthRuntimeService } from '@main/services/oauth/runtime/OAuthRuntimeService'
import { OfficialAnnouncementService } from '@main/services/OfficialAnnouncementService'
import { OpenClawService } from '@main/services/OpenClawService'
import { OvmsManager } from '@main/services/OvmsManager'
import { PdfTranslationService } from '@main/services/PdfTranslationService'
import { PluginPageService } from '@main/services/plugins/PluginPageService'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { ProcessManager } from '@main/services/process'
import { ProtocolService } from '@main/services/protocol/ProtocolService'
import { ProviderRegistryUpdaterService } from '@main/services/ProviderRegistryUpdaterService'
import { ProxyService } from '@main/services/proxy/ProxyService'
import { PythonService } from '@main/services/PythonService'
import { QuickAssistantService } from '@main/services/QuickAssistantService'
import { AttachmentPresenceService, OfficialRelayAccessService, RemoteAccessService } from '@main/services/remoteAccess'
import { RuntimeQuitConfirmationService } from '@main/services/RuntimeQuitConfirmationService'
import { SandboxService } from '@main/services/SandboxService'
import { ScreenshotOverlayService } from '@main/services/screenshot'
import { ScreenshotChatService } from '@main/services/ScreenshotChatService'
import { SelectionAgentWindowService } from '@main/services/selection/SelectionAgentWindowService'
import { SelectionService } from '@main/services/selection/SelectionService'
import { ShortcutService } from '@main/services/ShortcutService'
import { StorageMonitorService } from '@main/services/StorageMonitorService'
import { SubWindowService } from '@main/services/SubWindowService'
import { TerminalService } from '@main/services/terminal/TerminalService'
import { ThemeService } from '@main/services/ThemeService'
import { TrashService } from '@main/services/trash'
import { TrayService } from '@main/services/TrayService'
import { UsageBudgetNotificationService } from '@main/services/UsageBudgetNotificationService'
import { WebviewService } from '@main/services/webview'

/**
 * Centralized service registry.
 * Add services here for both runtime registration and type-safe resolution.
 *
 * Services managed by the lifecycle system should NOT export singleton instances.
 * Main process code accesses services via `application.get('ServiceName')`.
 * The service CLASS is exported for type references (e.g., @DependsOn, ServiceRegistry).
 *
 * @example
 * // Adding a new service:
 * import { NewService } from './path/NewService'
 *
 * export const services = {
 *   ...existingServices,
 *   NewService,  // ← Just add one line, types are auto-derived
 * } as const
 */

/**
 * Service registry object.
 * Key = service name for application.get('xxx')
 * Value = service class constructor
 */
export const services = {
  ConversationImportService,
  ComputerUseService,
  AutomationReplService,
  RemoteAccessService,
  MainNetworkDevtoolsService,
  WindowManager,
  UtilityProcessManager,
  TerminalService,
  AgentWorkspaceStorageService,
  DbService,
  ArtifactBackfillService,
  CacheService,
  DataApiService,
  IpcApiService,
  SubWindowService,
  PreferenceService,
  ErrorReportingService,
  TesseractRuntimeService,
  AnalyticsService,
  AppMenuService,
  AppService,
  SkillSubscriptionService,
  CodeCliService,
  CommandService,
  ConversationNavigationService,
  CitationPreviewService,
  CherryCloudService,
  OfficialRelayAccessService,
  CherryCloudNotificationService,
  DeepSeekHarnessService,
  HermesDashboardService,
  CodeBuddyWebUiService,
  LocalAgentWebUiService,
  LocalAgentInstallService,
  LocalAgentOverlayService,
  LocalAgentAuthService,
  FileManager,
  FileEditService,
  FileSaveStreamService,
  AttachmentPresenceService,
  FileIntakeService,
  DirectoryTreeManager,
  FileObservationService,
  FileProcessingService,
  PowerService,
  ProcessManager,
  RuntimeActivityService,
  RuntimeQuitConfirmationService,
  SelectionService,
  SelectionAgentWindowService,
  ShortcutService,
  ThemeService,
  TraceStorageService,
  NodeTraceService,
  ClaudeCodeTraceBridgeService,
  OvmsManager,
  ProtocolService,
  MediaProtocolService,
  ScreenshotOverlayService,
  ScreenshotChatService,
  ProxyService,
  NetworkService,
  StorageMonitorService,
  DoctorService,
  DoctorAgentService,
  LogRetentionService,
  RedactionRetentionService,
  PythonService,
  SandboxService,
  TrayService,
  WebviewService,
  BrowserSessionService,
  OAuthRuntimeService,
  MainWindowService,
  NotificationService,
  ConversationNotificationService,
  UsageBudgetNotificationService,
  OfficialAnnouncementService,
  QuickAssistantService,
  McpRuntimeService,
  McpTaskService,
  McpEventSubscriptionService,
  McpCatalogService,
  McpAppViewService,
  BinaryManager,
  PowerShellRuntimeService,
  OpenClawService,
  PdfTranslationService,
  PluginRegistryService,
  PluginPageService,
  PluginManagerService,
  ClaudeCodeBinaryService,
  ClaudeCodeProcessManager,
  AgentSessionRuntimeService,
  AgentDelegationService,
  AgentImportService,
  AgentTaskNotificationService,
  AgentTaskNotificationDispatchService,
  AgentSessionDeliveryService,
  AgentJobsService,
  AgentLifecycleService,
  ChannelManager,
  AiService,
  VoiceSessionService,
  InterpretationSessionService,
  InterpretationCaptionWindowService,
  InterpretationMicrophoneService,
  InterpretationSpeechDetectionService,
  InterpretationMicrophoneTestService,
  InterpretationMinutesService,
  InterpretationTranscriptService,
  SpokenTranslationService,
  InterpretationSpeakerService,
  ClaudeCodeWarmQueryManager,
  ClaudeCodeSessionStateService,
  AiStreamManager,
  ComposerFollowupQueueService,
  AsrInferenceService,
  TtsInferenceService,
  EmbeddingInferenceService,
  OcrInferenceService,
  RedactionInferenceService,
  LlmInferenceService,
  TranslationInferenceService,
  DiarizationInferenceService,
  LocalModelService,
  KnowledgeService,
  KnowledgeVectorStoreService,
  MiniAppRuntimeService,
  ApiGatewayService,
  AppUpdaterService,
  AutoBackupService,
  ProviderRegistryUpdaterService,
  CherryInModelSyncService,
  SchedulerService,
  JobManager,
  TrashService,
  VaultService
} as const

/** Auto-derived service name to instance type mapping */
export type ServiceRegistry = {
  [K in keyof typeof services]: InstanceType<(typeof services)[K]>
}

/** Service list for Application.registerAll() */
export const serviceList = Object.values(services) as ServiceConstructor[]
