import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type {
  Experimental_DownloadFunction as DownloadFunction,
  StopCondition,
  TelemetrySettings,
  ToolCallRepairFunction,
  ToolChoice,
  ToolSet
} from 'ai'

import type { AiPlugin } from '@cherrystudio/model-runtime/runtime'
import type { StringKeys } from '@cherrystudio/model-runtime/runtime'
import type {
  AgentLoopHooks,
  ErrorContext,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent
} from '@cherrystudio/model-runtime/types'
import type { EndpointType } from '@shared/data/types/model'

import type { MediaCapabilities } from '../../../messages/messageCapabilities'
import type { OutboundMediaBudget } from '../../../messages/outboundMediaBudget'
import type { AppProviderSettingsMap, CallOverrides, ContextOwner } from '../../../types'
import type { WrapLanguageModel } from '../retry/createRetryableWrap'

type AppProviderKey = StringKeys<AppProviderSettingsMap>

// ── Hooks ───────────────────────────────────────────────────────────

export type { AgentLoopHooks, ErrorContext, ToolExecutionEndEvent, ToolExecutionStartEvent }

// ── Agent options ───────────────────────────────────────────────────

export interface AgentOptions {
  // CallSettings
  maxOutputTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  presencePenalty?: number
  frequencyPenalty?: number
  stopSequences?: string[]
  seed?: number
  maxRetries?: number
  timeout?: number | { totalMs?: number; stepMs?: number; chunkMs?: number }
  headers?: Record<string, string | undefined>

  // Agent-specific
  output?: CallOverrides['output']
  toolChoice?: ToolChoice<ToolSet>
  /** Dynamic subset of tools without changing the type. */
  activeTools?: string[]
  providerOptions?: ProviderOptions
  /** Custom context passed to tool execute functions. */
  context?: unknown
  /** Repair tool calls that fail to parse. */
  repairToolCall?: ToolCallRepairFunction<ToolSet>
  /** Download fallback when the model doesn't support a media type directly. */
  download?: DownloadFunction

  // Loop control
  /** Default: AI SDK default (`stepCountIs(20)`). */
  stopWhen?: StopCondition<ToolSet> | Array<StopCondition<ToolSet>>
  telemetry?: TelemetrySettings
}

// ── Params ──────────────────────────────────────────────────────────

type ModelErrorContext = { providerId: string; modelId: string }

export interface AgentLoopParams<T extends AppProviderKey = AppProviderKey> {
  contextOwner?: ContextOwner
  endpointType?: EndpointType
  providerId: T
  providerSettings: AppProviderSettingsMap[T]
  modelId: string
  /** App provider/model identifiers attached to normalized stream errors. */
  errorContext?: ModelErrorContext | (() => ModelErrorContext)
  /** Stable id for the first assistant UIMessage emitted by this execution. */
  messageId?: string
  plugins?: AiPlugin[]
  /** Wraps the resolved model (e.g. ai-retry retry/fallback) before the agent uses it. */
  wrapModel?: WrapLanguageModel
  tools?: ToolSet
  system?: string
  options?: AgentOptions
  /** Independent hook contributors folded by `composeHooks`. */
  hookParts?: ReadonlyArray<Partial<AgentLoopHooks>>
  /** Modalities the model accepts; unsupported media is stripped before conversion. */
  mediaCapabilities?: MediaCapabilities
  /** Media a tool result may carry to this wire+model; defaults to `mediaCapabilities`. */
  toolResultMediaCapabilities?: MediaCapabilities
  /** Optional outbound body limit + media budget applied when hydrating persisted tool media. */
  mediaBudget?: { bodyLimit: number; hardBodyLimit?: number; budget: OutboundMediaBudget }
}
