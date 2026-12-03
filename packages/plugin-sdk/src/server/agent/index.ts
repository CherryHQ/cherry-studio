import { type CallContext, defineCollectorHook, defineObserverHook, type PolicyHookDecision } from '..'
import type { StandardSchemaV1 } from '../../shared'

export type { PolicyHookDecision }

export interface AgentToolDefinition<TInput = Record<string, unknown>> {
  readonly name: string
  readonly description: string
  readonly inputSchema: StandardSchemaV1<unknown, TInput>
  readonly replaySafety: 'read-only' | 'idempotent' | 'unsafe'
  readonly visibility?: readonly ('model' | 'app')[]
  execute(
    input: TInput,
    ctx: CallContext
  ): Promise<{
    readonly text: string
    readonly structured?: { readonly kind: string; readonly version: number; readonly payload: unknown }
  }>
}

export interface AgentTurnBeforeInput {
  readonly sessionId: string
  readonly workspacePath: string
  readonly assistantMessageId: string
}

export interface AgentTurnAfterInput {
  readonly sessionId: string
  readonly workspacePath: string
  readonly assistantMessageId: string
  readonly status: 'completed' | 'failed' | 'aborted'
}

export interface AgentContextProvideInput {
  readonly sessionId: string
  readonly workspacePath: string
}

export interface AgentContextContribution {
  readonly id: string
  readonly content: string
  readonly priority?: number
}

export const agentTurnBeforeHook = defineObserverHook<AgentTurnBeforeInput>('agent.turn.before')
export const agentTurnAfterHook = defineObserverHook<AgentTurnAfterInput>('agent.turn.after')
export const agentContextProviderHook = defineCollectorHook<AgentContextProvideInput, AgentContextContribution>(
  'agent.context.provide'
)
