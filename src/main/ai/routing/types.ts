import type { LanguageModelV3 } from '@ai-sdk/provider'

import type { UniqueModelId } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

/** How one transport attempt reports to the routing middleware. */
export interface RoutingAttempt {
  /**
   * Whether a failure before the first content moves to the next model. `modelAddress` is the gateway address the
   * attempt actually called, which a pinned tool continuation can make differ from the routed one.
   */
  canSwitch(failure: unknown, modelAddress: string): boolean
  /** Records the model that started answering. */
  started(modelAddress: string): void
}

/** The size and media of what a turn sends, as far as routing needs it. */
export interface TurnContent {
  /** Estimated input tokens. */
  inputTokens: number
  sendsImages: boolean
}

/** The transport-independent facts a model router plans one turn from. */
export interface TurnRoutingContext {
  /** Keys the conversation's stickiness; distinct namespaces must not collide. */
  conversationId: string
  /** `agent` for agent turns; otherwise derived from whether the turn runs tools. */
  agent: boolean
  content: TurnContent
  usesTools: boolean
  reasoningEffort: ReasoningEffortOption | undefined
  maxOutputTokens: number | undefined
}

/** One planned turn: the models to try, how to switch between them, and how to remember the answer. */
export interface ModelTurnRoute {
  /** The model the turn starts on. */
  uniqueModelId: UniqueModelId
  /** The later attempts, in order. */
  fallbackModelIds: UniqueModelId[]
  /** Whether a failed attempt may move to the next model: only under the operator's policy, before first content. */
  shouldSwitchModel: (error: unknown) => boolean
  /** The model that produced the turn's first content, which every later step of the turn stays on. */
  answeredModelId: () => UniqueModelId | null
  /** Records the model that answered as the conversation's routing choice. */
  commit: (uniqueModelId: UniqueModelId) => void
  /** Locks an attempt at its first content and records it as the conversation's routing choice. */
  wrapAttempt: (model: LanguageModelV3, uniqueModelId: UniqueModelId) => LanguageModelV3
}

/** A model that routes its own turns to real models; hosts stay ignorant of the concrete policy. */
export interface ModelRouter {
  /** The virtual model this router answers for. */
  readonly modelId: UniqueModelId
  /** Whether a gateway model address selects this router; the router owns its own address rules. */
  matchesAddress?: (address: string) => boolean
  /** The stickiness key of an Agent session, kept apart from chat topic ids. */
  agentConversationId(agentSessionId: string): string
  /** Plans one turn from the current operator policy. */
  route(context: TurnRoutingContext): Promise<ModelTurnRoute>
}
