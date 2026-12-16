import type {
  CacheMode,
  CallToolResult,
  ClientCapabilities,
  InputRequiredResult,
  CreateMessageRequestParamsBase,
  CreateMessageResult,
  ElicitRequest,
  ElicitResult,
  GetPromptResult,
  ListResourceTemplatesResult,
  Prompt,
  ProtocolEra,
  ReadResourceResult,
  Resource,
  Root,
  ServerCapabilities,
  Tool
} from '@modelcontextprotocol/client'

import type { McpSkill } from '@shared/types/mcpSkills'

import type {
  EventDescriptor,
  McpEventStreamNotification,
  OpenEventStreamHandle,
  PollEventsParams,
  PollEventsResult,
  StreamEventsParams
} from '../extensions/events'
import type { CreateTaskResult, DetailedTask } from '../extensions/tasks'

export interface McpInteractionContext {
  windowId?: string
  allowInteractiveAuthorization?: boolean
  topicId?: string
  agentId?: string
  sessionId?: string
  requestId?: string
  model?: string
  roots?: ReadonlyArray<Root>
  requestElicitation?: (request: ElicitRequest, signal: AbortSignal) => Promise<ElicitResult>
  sample?: (request: CreateMessageRequestParamsBase, signal: AbortSignal) => Promise<CreateMessageResult>
  requestRoots?: (roots: ReadonlyArray<Root>, signal: AbortSignal) => Promise<boolean>
}

export interface McpConnectionEvents {
  toolsChanged(error: Error | null, tools: Tool[] | null): void
  promptsChanged(error: Error | null, prompts: Prompt[] | null): void
  resourcesChanged(error: Error | null, resources: Resource[] | null): void
  resourceUpdated(uri: string): void
  taskUpdated?(task: DetailedTask): void
  eventsChanged?(error: Error | null): void
  eventStreamNotification?(notification: McpEventStreamNotification): void
  log(level: string, logger: string | undefined, data: unknown): void
}

export type McpResourceObservationState = 'subscribed' | 'reconnecting' | 'unsupported' | 'closed'
export interface McpResourceObservation {
  close(): Promise<void>
}

export interface McpRequestOptions {
  signal: AbortSignal
  timeoutMs: number
  resetTimeoutOnProgress?: boolean
  maxTotalTimeoutMs?: number
  interactionContext?: McpInteractionContext
}

export type McpCallToolOrTaskResult =
  | { kind: 'complete'; result: CallToolResult }
  | { kind: 'task'; task: CreateTaskResult }

export interface McpCallToolOptions extends McpRequestOptions {
  onProgress?: (progress: number, total?: number) => void
  onTaskStatus?: (task: DetailedTask) => void
}

export type McpForwardMethod = 'tools/call' | 'prompts/get' | 'resources/read'
export type McpForwardResult = CallToolResult | GetPromptResult | ReadResourceResult | InputRequiredResult
export interface McpForwardOptions extends McpCallToolOptions {
  capabilities: ClientCapabilities
  /** Known definition of the forwarded tool; saves a tools/list round trip per call. */
  toolDefinition?: Tool
  /** Gateway caller fingerprint binding opaque task continuation state to its originating client. */
  callerKey?: string
}

/**
 * Main-only MCP connection boundary. Desktop callers receive completed results;
 * forwardRequest preserves opaque MRTR state for an external gateway client.
 * SDK clients and transports remain private to the connection implementation.
 */
export interface McpConnection {
  readonly era: ProtocolEra
  readonly serverVersion: string | null
  readonly serverCapabilities: ServerCapabilities | undefined
  readonly instructions: string | undefined
  readonly supportsTasks: boolean
  readonly supportsEvents: boolean

  listEvents(options?: McpRequestOptions): Promise<EventDescriptor[]>
  pollEvents(params: PollEventsParams, options?: McpRequestOptions): Promise<PollEventsResult>
  openEventStream(params: StreamEventsParams, options?: McpRequestOptions): Promise<OpenEventStreamHandle>
  listSkills(options?: McpRequestOptions): Promise<McpSkill[]>
  getSkill(uri: string, options?: McpRequestOptions): Promise<McpSkill>
  listTools(cacheMode?: CacheMode, signal?: AbortSignal): Promise<Tool[]>
  callTool(name: string, args: unknown, options: McpCallToolOptions): Promise<CallToolResult>
  callToolOrTask(name: string, args: unknown, options: McpCallToolOptions): Promise<McpCallToolOrTaskResult>
  subscribeTaskNotifications?(taskIds: string[], signal?: AbortSignal): Promise<void>
  validateToolResultOutput?(name: string, result: CallToolResult, signal: AbortSignal): Promise<void>
  getTask(taskId: string, options?: McpRequestOptions): Promise<DetailedTask>
  updateTask(taskId: string, inputResponses: Record<string, unknown>, options?: McpRequestOptions): Promise<void>
  cancelTask(taskId: string, options?: McpRequestOptions): Promise<void>
  fulfillTaskInputRequests(
    inputRequests: Record<string, unknown>,
    options: McpRequestOptions
  ): Promise<Record<string, unknown>>
  forwardRequest(
    method: McpForwardMethod,
    params: Record<string, unknown>,
    options: McpForwardOptions
  ): Promise<McpForwardResult>
  listPrompts(cacheMode?: CacheMode): Promise<Prompt[]>
  getPrompt(name: string, args?: Record<string, string>, options?: McpRequestOptions): Promise<GetPromptResult>
  listResources(cacheMode?: CacheMode, signal?: AbortSignal): Promise<Resource[]>
  listResourceTemplates(
    cacheMode?: CacheMode,
    signal?: AbortSignal
  ): Promise<ListResourceTemplatesResult['resourceTemplates']>
  readResource(uri: string, cacheMode?: CacheMode, options?: McpRequestOptions): Promise<ReadResourceResult>
  observeResource(uri: string, onState: (state: McpResourceObservationState) => void): McpResourceObservation
  health(): Promise<void>
  close(): Promise<void>
}
