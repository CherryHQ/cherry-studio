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
import type { AiChatRequest, AiStreamRequest, AppProviderId } from '../../../types'
import type { ResolvedReasoningInvocation } from '../../../utils/reasoningSerializers'
import type { TaskAuxiliaryTokenUsage, TaskBudgetLiveState } from '../loop/toolLoopTermination'
import type { ResolvedCapabilities } from './capabilities'

export type { AppProviderKey, SdkConfig, ToolApplyScope }

export interface RequestScope extends ToolApplyScope {
  readonly traceContext?: AgentRuntimeTraceContext
  readonly request: AiChatRequest &
    Pick<AiStreamRequest, 'messages' | 'messageId' | 'taskTokenBudgetExhausted' | 'taskTokenBudgetPriorUsedTokens'>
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
  /** Reports compaction progress to the UI (see CompactionSink). */
  readonly compactionSink?: CompactionSink
  /**
   * Mutable per-request counter for billed calls whose usage never lands in
   * the AI SDK `steps` (compaction summaries, tool-call repair). The task
   * token-budget stop reads it live; the same calls are persisted as usage
   * rows, so seeding/breakdown agree with the in-loop cap.
   */
  readonly taskAuxiliaryTokenUsage?: TaskAuxiliaryTokenUsage
  /**
   * Snapshot of the shared auxiliary counter at this build's creation. Only
   * a lazily-built fallback shares a counter that already carries charges:
   * its budget seed (persisted projection at activation) includes those
   * charges, so its live guards count only growth beyond this snapshot.
   * `undefined`/0 for the primary build of a task.
   */
  readonly taskAuxiliaryTokenBudgetBaseline?: number
  /**
   * Completed-step usage of the live loop this build belongs to, shared
   * across primary/fallback builds via the auxiliary counter. Updated at
   * each `prepareStep` boundary; auxiliary guards read it live so a repair
   * or overflow fold is charged for main steps already billed in-loop.
   */
  readonly taskBudgetLiveState?: TaskBudgetLiveState
  /**
   * Snapshot of `taskBudgetLiveState.stepsUsedTokens` at this build's
   * creation. A fallback's seed already includes the steps billed before
   * activation, so its live guards subtract this baseline.
   */
  readonly taskBudgetStepsBaseline?: number
}
