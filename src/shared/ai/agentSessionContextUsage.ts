import * as z from 'zod'

import type { OperationResult, ThreadContextUsage } from '@cherrystudio/agent-runtime'

/** Product model association for a harness-owned context reading. */
export interface AgentSessionContextUsage {
  readonly modelId?: string
  /** Session that owns a cached reading; stamped when the runtime publishes it. */
  readonly sessionId?: string
  readonly result: OperationResult<ThreadContextUsage>
}

const ContextCategoryKeySchema = z.enum([
  'messages',
  'system-prompt',
  'system-tools',
  'mcp-tools',
  'mcp-instructions',
  'memory-files',
  'skills',
  'agents',
  'other'
])

const NonnegativeFiniteNumber = z.number().nonnegative().refine(Number.isFinite)

const ContextTokenCountSchema = z.object({
  tokens: NonnegativeFiniteNumber,
  precision: z.enum(['reported', 'estimated'])
})

const ContextCategorySchema = ContextTokenCountSchema.extend({
  id: z.string(),
  key: ContextCategoryKeySchema,
  label: z.string().optional(),
  occupancy: z.enum(['included', 'deferred'])
})

const ContextResourceSchema = z.object({
  id: z.string(),
  category: ContextCategoryKeySchema,
  name: z.string(),
  source: z.string().optional(),
  count: ContextTokenCountSchema.optional(),
  state: z.enum(['loaded', 'deferred']).optional()
})

const ThreadContextUsageSchema = z.object({
  model: z.string(),
  revision: z.string(),
  contextWindow: NonnegativeFiniteNumber.optional(),
  used: ContextTokenCountSchema.optional(),
  basis: z.enum(['current-context', 'last-request']),
  outputReservation: ContextTokenCountSchema.optional(),
  reserved: ContextTokenCountSchema.optional(),
  free: ContextTokenCountSchema.optional(),
  breakdown: z
    .object({
      coverage: z.enum(['partial', 'complete']),
      categories: z.array(ContextCategorySchema).readonly()
    })
    .optional(),
  resources: z.array(ContextResourceSchema).readonly().optional()
})

export const PersistedAgentSessionContextUsageSchema = z.object({
  modelId: z.string().optional(),
  sessionId: z.string().min(1),
  result: z.object({
    status: z.literal('confirmed'),
    value: ThreadContextUsageSchema
  })
})

/** Confirmed context-usage snapshot persisted on `agent_session` across idle/restarts. */
export interface PersistedAgentSessionContextUsage {
  readonly modelId?: string
  readonly sessionId: string
  readonly result: {
    readonly status: 'confirmed'
    readonly value: ThreadContextUsage
  }
}

export const AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY = (sessionId: string) =>
  `agent.session.context_usage.${sessionId}` as const
