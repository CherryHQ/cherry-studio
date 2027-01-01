/**
 * Per-request read-only scope shared by every step that builds the final
 * AgentLoopParams. Constructed once per `streamText` / `generateText` call
 * and threaded through `RequestFeature` contributions and the Phase 2
 * finalize helpers.
 *
 * `ToolApplyScope` lives in `tools/types.ts` so the tool layer can reference
 * it without importing from `agentParams/`. We re-export here for callers
 * that already pull from `agentParams/`.
 */

import type { ResolvedReasoningProfile, ResolvedServiceTierControl } from '@data/services/ProviderRegistryService'
import type { CompressionModelDescriptor } from '@main/ai/contextBuild/resolveCompressionModel'
import type { CompactionSink } from '@shared/ai/compaction'
import type { EffectiveContextSettings } from '@shared/data/types/contextSettings'
import type { EndpointType, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { AgentRuntimeTraceContext } from '../../../observability'
import type { AppProviderKey, SdkConfig } from '../../../provider/sdkConfig'
import type { RequestContext } from '../../../tools/adapters/aiSdk/context'
import type { ToolRegistry } from '../../../tools/adapters/aiSdk/registry'
import type { ToolApplyScope } from '../../../tools/adapters/aiSdk/types'
import type { AiChatRequest, AiStreamRequest, AppProviderId, InProcessUsageContext } from '../../../types'
import type { ResolvedReasoningInvocation } from '../../../utils/reasoningSerializers'
import type { ResolvedCapabilities } from './capabilities'

export type { AppProviderKey, SdkConfig, ToolApplyScope }

export interface RequestScope extends ToolApplyScope {
  readonly traceContext?: AgentRuntimeTraceContext
  readonly request: AiChatRequest &
    Pick<AiStreamRequest, 'messages' | 'source'> & {
      usageContext?: InProcessUsageContext
      verifiedAgentSessionId?: string
    }
  readonly signal: AbortSignal | undefined
  readonly registry: ToolRegistry
  readonly model: Model
  readonly provider: Provider
  readonly capabilities: ResolvedCapabilities | undefined
  readonly sdkConfig: SdkConfig
  readonly replayRouteId: string
  readonly endpointType: EndpointType | undefined
  readonly aiSdkProviderId: AppProviderId
  readonly reasoningProfile: ResolvedReasoningProfile
  readonly reasoning: ResolvedReasoningInvocation
  readonly serviceTierControl?: ResolvedServiceTierControl
  readonly requestContext: RequestContext
  /** Resolved context-build settings (global prefs; assistant/topic
   *  overrides wired in P2-D). */
  readonly contextSettings: EffectiveContextSettings
  /** Pre-resolved compression model (explicit pick, else current request
   *  model). null when compression is disabled or resolution failed. */
  readonly compressionModel: CompressionModelDescriptor | null
  /** Resolved `max_tokens` for this request, if any — billed against the window
   *  alongside the prompt, so compaction triggers use the input room, not the raw window. */
  readonly requestedMaxOutputTokens?: number
  /** Reports compaction progress to the UI (see CompactionSink). */
  readonly compactionSink?: CompactionSink
}
