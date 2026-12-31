import type { PromptSchema, ResourceSchema, ResourceTemplateSchema, ToolSchema } from '@modelcontextprotocol/core'
import type { DeliveryMode, EventDescriptor } from '@modelcontextprotocol/core/ext/events'
import type { Skill } from '@modelcontextprotocol/core/ext/skills'
import type { TaskStatus } from '@modelcontextprotocol/core/ext/tasks'

/** Public Cherry identity. Credentials, launch configuration and trust decisions stay in the host. */
export interface McpServer {
  id: string
  name: string
  type?: McpServerType
  description?: string
  isActive: boolean
  installSource?: McpServerInstallSource
  sourcePluginId?: string
  sourcePluginEnabled?: boolean
}

export type McpServerType = 'stdio' | 'sse' | 'streamableHttp' | 'inMemory'
export type McpServerInstallSource = 'builtin' | 'manual' | 'ai_assisted' | 'protocol' | 'plugin' | 'unknown'

/** Only serverId identifies the source. Several servers may share a display name. */
export interface McpServerOrigin {
  serverId: string
  serverName: string
}

/** Identifies the requesting conversation. Main verifies its current Agent and server selection. */
export interface McpSessionOwner {
  agentId: string
  sessionId: string
}

export interface McpServerInstructions extends McpServerOrigin {
  text: string
  truncated: boolean
}

export interface McpProgressEvent {
  callId: string
  topicId?: string
  progress: number // 0-1 range (negative when only statusMessage is updated)
  statusMessage?: string
}

export interface McpServerLogEntry {
  timestamp: number
  level: 'debug' | 'info' | 'warn' | 'error' | 'stderr' | 'stdout'
  message: string
  data?: unknown
  source?: string
}

export type McpTool = ReturnType<typeof ToolSchema.parse> &
  McpServerOrigin & {
    /** Cherry wire ID, distinct from the original MCP tool name. */
    id: string
    type: 'mcp'
  }
export type McpPrompt = ReturnType<typeof PromptSchema.parse> & McpServerOrigin & { id: string }
export type McpPromptArguments = NonNullable<McpPrompt['arguments']>[number]
export type McpResource = ReturnType<typeof ResourceSchema.parse> & McpServerOrigin & { text?: string; blob?: string }
export type McpResourceTemplate = ReturnType<typeof ResourceTemplateSchema.parse> & McpServerOrigin
export type McpSkill = Skill
export type McpSkillEntry = Skill & McpServerOrigin

export type McpEventDescriptor = Partial<EventDescriptor> & {
  name: string
  title?: string
  defaultPollIntervalMs?: number
}
export type McpEventDeliveryMode = Exclude<DeliveryMode, 'webhook'>
export type McpEventSubscriptionScope = 'session' | 'agent'
export type McpEventSubscriptionLifecycle = 'once' | 'ttl' | 'manual' | 'persistent'
export type McpEventPermissionProfile = 'readonly_notify' | 'elevated'
export type McpEventSubscriptionStatus = 'active' | 'paused' | 'circuit_open' | 'error' | 'completed'
export type McpEventSubscriptionReasonCode = 'kill_switch' | 'server_changed' | 'circuit_breaker'

export type McpEventCatalogItem = McpServerOrigin &
  Pick<McpEventDescriptor, 'name' | 'title' | 'description' | 'inputSchema' | 'payloadSchema' | 'delivery'> & {
    supported: boolean
    preferredMode: McpEventDeliveryMode | null
    unsupportedReason?: string
  }

export interface McpEventSubscriptionSummary extends McpServerOrigin {
  id: string
  scope: McpEventSubscriptionScope
  agentId: string
  sessionId: string | null
  eventName: string
  deliveryMode: McpEventDeliveryMode
  lifecycle: McpEventSubscriptionLifecycle
  expiresAt: number | null
  debounceMs: number
  instruction: string
  reuseSession: boolean
  permissionProfile: McpEventPermissionProfile
  consecutiveAutoFires: number
  status: McpEventSubscriptionStatus
  lastError: string | null
  lastErrorCode: McpEventSubscriptionReasonCode | null
  lastFiredAt: number | null
  createdAt: number
  updatedAt: number
}

export type McpTaskStatus = TaskStatus
export interface McpTaskSummary extends McpServerOrigin {
  /** Local job identity. The issuing server owns remoteTaskId. */
  id: string
  remoteTaskId: string
  toolName: string
  agentId: string | null
  sessionId: string | null
  topicId: string | null
  status: McpTaskStatus
  statusMessage: string | null
  pollIntervalMs: number | null
  ttlMs: number | null
  expiresAt: number | null
  detached: boolean
  questionDigest: string | null
  createdAt: number
  updatedAt: number
}

export interface McpTaskDetail extends McpTaskSummary {
  pendingInputRequests: Record<string, unknown> | null
  result: unknown | null
  errorText: string | null
}
