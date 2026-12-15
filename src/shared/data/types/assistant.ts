/**
 * Assistant runtime configuration types
 *
 * Shared inference parameters, tool references, and context source toggles.
 */

import * as z from 'zod'

import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import type { AgentLanguage } from './agentLanguage'
import type { ContextSettingsOverride } from './contextSettings'
import type { ReasoningSummary, ServiceTierSelection, UniqueModelId } from './model'

// ============================================================================
// Sub-Schemas & Constants
// ============================================================================

/** MCP server interaction mode */
export const McpModeSchema = z.enum(['disabled', 'auto', 'manual'])
export type McpMode = z.infer<typeof McpModeSchema>

/**
 * Effective mcpMode when `settings.mcpMode` is unset. Single source of truth —
 * main's resolver and the composer MCP selector must agree.
 * 'manual' = only explicitly linked servers.
 */
export const DEFAULT_MCP_MODE: McpMode = 'manual'

export type AssistantReplyLanguage = { mode: 'inherit' } | { mode: 'off' } | { mode: 'custom'; language: AgentLanguage }

/** Accepted range for `settings.maxToolCalls`. The editor's spinner bounds and main's
 *  `resolveToolCallLimit` validation must agree, or a value the UI accepts silently
 *  falls back to the default at request time. */
export const MIN_TOOL_CALLS = 1
export const MAX_TOOL_CALLS = 1000

/**
 * Runtime settings — inference parameters + context source toggles.
 *
 * Default values are centralized in `DEFAULT_ASSISTANT_SETTINGS`.
 *
 * `enable*` flags control whether the corresponding parameter is sent to the model.
 * When `enable* = false`, the value is still stored but not used — the model's own
 * default takes effect.
 */
export interface AssistantSettings {
  temperature: number
  enableTemperature: boolean
  topP: number
  enableTopP: boolean
  maxTokens: number
  enableMaxTokens: boolean
  reasoning_effort: ReasoningEffortOption
  reasoning_summary?: ReasoningSummary
  service_tier?: ServiceTierSelection
  mcpMode: McpMode
  enableBrowser?: boolean
  maxToolCalls: number
  enableMaxToolCalls: boolean
  enableWebSearch: boolean
  enableGenerateImage: boolean
  replyLanguage?: AssistantReplyLanguage
  contextSettings?: ContextSettingsOverride | null
}

/** Pre-computed default settings object — avoids runtime parse() on every conversion */
export const DEFAULT_ASSISTANT_SETTINGS: AssistantSettings = {
  temperature: 1.0,
  enableTemperature: false,
  topP: 1,
  enableTopP: false,
  maxTokens: 4096,
  enableMaxTokens: false,
  reasoning_effort: 'default',
  mcpMode: DEFAULT_MCP_MODE,
  maxToolCalls: 100,
  enableMaxToolCalls: true,
  enableWebSearch: false,
  enableGenerateImage: false
}

export interface Assistant {
  id: string
  name: string
  prompt: string
  emoji: string
  avatarFileId?: string
  avatarSrc?: string
  description: string
  settings: AssistantSettings
  modelId: UniqueModelId | null
  groupId: string | null
  orderKey: string
  mcpServerIds: string[]
  knowledgeBaseIds: string[]
  createdAt: string
  updatedAt: string
  deletedAt?: string
  modelName: string | null
}
