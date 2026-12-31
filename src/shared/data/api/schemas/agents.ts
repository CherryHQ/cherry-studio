/**
 * Agents domain API Schema definitions
 *
 * Covers agents and scheduled tasks.
 * Entity schemas live here (Rule C/D: entity role wins when a type is both
 * a response payload and an entity). DTOs are derived via .pick().
 */
import * as z from 'zod'

import { AGENT_PERMISSION_MODES } from '@cherrystudio/agent-runtime/cli'
import { AgentPromptOverridesPatchSchema, AgentPromptOverridesSchema } from '@shared/ai/agentPromptSections'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { LocalAgentAccountSchema, LocalAgentConfigurationSchema, LocalAgentRuntimeSchema } from '@shared/ai/localAgent'
import {
  AgentTaskRunFilterSchema,
  AgentTaskRunReportStateSchema,
  AgentTaskRunTriggerSchema
} from '@shared/data/api/schemas/agentTaskRuns'
import { AgentLanguageSchema } from '@shared/data/types/agentLanguage'
import { FileEntryIdSchema } from '@shared/data/types/file'
import { ServiceTierSelectionSchema, UniqueModelIdSchema } from '@shared/data/types/model'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'
import { isSensitiveKey } from '@shared/utils/redaction'

import type { OffsetPaginationResponse } from '../types'
import type { OrderEndpoints } from './_endpointHelpers'
import { AgentSessionWorkspaceSourceSchema } from './agentWorkspaces'
import { TimeTriggerSchema } from './jobs'

// ============================================================================
// Field atoms (shared validators reused across entity and DTO schemas)
// ============================================================================

export const AgentNameAtomSchema = z.string().min(1)
export const ModelIdAtomSchema = z.string().min(1)
export const TimeoutMinutesAtomSchema = z.number().min(1).nullable().optional()
export const AgentToolNameSetSchema = z.array(z.string()).transform((items) => Array.from(new Set(items)))
export const AgentSkillIdSetSchema = z.array(z.string().min(1)).transform((items) => Array.from(new Set(items)))
export const AgentKnowledgeBaseIdSetSchema = z.array(z.string().min(1)).transform((items) => Array.from(new Set(items)))
export const AgentSkillUpdateSchema = z.strictObject({
  skillId: z.string().min(1),
  isEnabled: z.boolean()
})
export const AgentSkillUpdateListSchema = z.array(AgentSkillUpdateSchema).transform((items) => {
  const bySkillId = new Map<string, z.infer<typeof AgentSkillUpdateSchema>>()
  for (const item of items) bySkillId.set(item.skillId, item)
  return Array.from(bySkillId.values())
})
export type AgentSkillUpdateDto = z.infer<typeof AgentSkillUpdateSchema>

export const AgentPermissionModeSchema = z.enum(AGENT_PERMISSION_MODES)
export type AgentPermissionMode = z.infer<typeof AgentPermissionModeSchema>
export const AGENT_TYPES = ['claude-code', 'pi-durable', 'local'] as const
export const AgentTypeSchema = z.enum(AGENT_TYPES)
export type AgentType = z.infer<typeof AgentTypeSchema>
export const AGENT_SUBAGENT_CONTEXTS = ['clean', 'inherit'] as const
export const AgentSubagentContextSchema = z.enum(AGENT_SUBAGENT_CONTEXTS)
export type AgentSubagentContext = z.infer<typeof AgentSubagentContextSchema>
export const AgentSchedulerTypeSchema = z.enum(['cron', 'interval', 'one-time'])

const LocalAgentBindingInputSchema = LocalAgentConfigurationSchema.extend({
  enabled: LocalAgentConfigurationSchema.shape.enabled.removeDefault().optional(),
  args: LocalAgentConfigurationSchema.shape.args.removeDefault().optional(),
  env: LocalAgentConfigurationSchema.shape.env.removeDefault().optional(),
  providerId: z.string().optional()
})
export const CreateLocalAgentBindingSchema = LocalAgentBindingInputSchema.extend({
  account: LocalAgentAccountSchema.optional()
})
export type CreateLocalAgentBindingDto = z.infer<typeof CreateLocalAgentBindingSchema>
export const UpdateLocalAgentBindingSchema = LocalAgentBindingInputSchema.partial().extend({
  clearEnvironment: z.array(z.string()).optional()
})

export const AgentConfigurationSchema = z
  .object({
    avatar: z.string().optional(),
    slash_commands: z.array(z.string()).optional(),
    permission_mode: AgentPermissionModeSchema.optional(),
    reasoning_effort: ReasoningEffortOptionSchema.optional(),
    service_tier: ServiceTierSelectionSchema.optional(),
    env_vars: z.record(z.string(), z.string()).optional(),
    auto_compact_pct: z.number().int().min(10).max(80).optional(),
    bootstrap_completed: z.boolean().optional(),
    bootstrap_disabled: z.boolean().optional(),
    scheduler_enabled: z.boolean().optional(),
    scheduler_type: AgentSchedulerTypeSchema.optional(),
    scheduler_cron: z.string().optional(),
    scheduler_interval: z.number().optional(),
    scheduler_one_time_delay: z.number().optional(),
    scheduler_last_run: z.string().optional(),
    builtin_role: z
      .enum([BUILTIN_AGENT_ROLE.ASSISTANT, BUILTIN_AGENT_ROLE.SUPPORT, BUILTIN_AGENT_ROLE.DOCTOR])
      .optional(),
    language: AgentLanguageSchema.nullable().optional(),
    claude_code_native_prompt_enabled: z.boolean().optional(),
    /** Whether non-forked Pi Durable subagents start clean (default) or inherit the parent prompt and desktop context. */
    subagent_context: AgentSubagentContextSchema.optional(),
    /** The Agent's own text for editable blocks of its System Prompt. */
    prompt_overrides: AgentPromptOverridesSchema.optional(),
    /** Marks a user-created Agent profile backed by a shared local runtime provider. */
    local_profile: z.boolean().optional()
  })
  // .loose() (passthrough) is intentional: the configuration object is stored as a JSON blob
  // and may contain keys written by older or newer versions of the app. Unknown fields must
  // survive a round-trip through parse() so they are not silently dropped on the next save.
  .loose()
  .extend({ localRuntime: z.never().optional() })
export type AgentConfiguration = z.infer<typeof AgentConfigurationSchema>

/**
 * Read-side sanitizer for stored configuration JSON.
 *
 * `safeParse` failure on `.loose()` schemas means a *known* key has the wrong
 * type — not unknown extras. Returning the raw blob as-is would launder a
 * type mismatch (e.g. `permission_mode: 5`) into the response, defeating downstream
 * `?? DEFAULT` fallbacks. Instead, drop only the offending top-level keys so
 * those branches can fire normally; well-typed fields and unknown extras are
 * preserved.
 */
export function sanitizeAgentConfiguration(raw: unknown): {
  data: AgentConfiguration | undefined
  invalidKeys: string[]
} {
  if (raw == null) return { data: undefined, invalidKeys: [] }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { data: undefined, invalidKeys: ['<root>'] }
  }
  const parsed = AgentConfigurationSchema.safeParse(raw)
  if (parsed.success) return { data: parsed.data, invalidKeys: [] }

  const invalidKeys = Array.from(
    new Set(parsed.error.issues.map((i) => i.path[0]).filter((p): p is string => typeof p === 'string'))
  )
  const filtered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!invalidKeys.includes(key)) filtered[key] = value
  }
  const reparsed = AgentConfigurationSchema.safeParse(filtered)
  return {
    data: reparsed.success ? reparsed.data : {},
    invalidKeys
  }
}

// ============================================================================
// Agent entity schemas (Rule C: entity schemas live in src/shared/data/api/schemas/)
// ============================================================================

/** Core mutable fields shared between agent and session rows. */
export const AgentBaseSchema = z.strictObject({
  name: AgentNameAtomSchema,
  description: z.string().optional(),
  instructions: z.string().optional(),
  model: UniqueModelIdSchema,
  planModel: UniqueModelIdSchema.optional(),
  smallModel: UniqueModelIdSchema.optional(),
  mcps: z.array(z.string()).optional(),
  /** Knowledge base IDs linked through agent_knowledge_base. Empty = kb_* tools are not exposed to the agent. */
  knowledgeBaseIds: AgentKnowledgeBaseIdSetSchema.optional(),
  /** Opt-out list of disabled tool names (empty = all enabled). Drives SDK disallowedTools and PreToolUse denial. */
  disabledTools: AgentToolNameSetSchema.optional(),
  configuration: AgentConfigurationSchema.optional()
})
export type AgentBase = z.infer<typeof AgentBaseSchema>

/** Pick-set for agent mutable fields — used for DTO derivation and service update logic. */
export const AGENT_MUTABLE_FIELDS = {
  name: true,
  description: true,
  instructions: true,
  model: true,
  planModel: true,
  smallModel: true,
  mcps: true,
  knowledgeBaseIds: true,
  disabledTools: true,
  configuration: true
} as const

export const AgentEntitySchema = AgentBaseSchema.extend({
  id: z.string(),
  type: AgentTypeSchema,
  localRuntime: LocalAgentRuntimeSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Persistent ordering key. Read-only; modified only through order endpoints. */
  orderKey: z.string(),
  model: UniqueModelIdSchema.nullable(),
  /** Read-only soft-delete timestamp, present only for trashed agents. */
  deletedAt: z.string().optional(),
  /**
   * Human-readable primary model name resolved from the current runtime Model
   * at read time. Edits still go through the `model` UniqueModelId field.
   */
  avatarFileId: FileEntryIdSchema.optional(),
  avatarSrc: z.string().optional(),
  modelName: z.string().nullable()
})

export type AgentEntity = z.infer<typeof AgentEntitySchema>

/**
 * Precondition evaluated at fire time. A failing guard skips the run — no agent
 * turn is started — and the run log records it as `skipped` with a reason.
 */
export const TaskGuardSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('always') }),
  /** Proceed only when the file exists and was modified after the last executed run started. */
  z.strictObject({
    type: z.literal('file_changed'),
    path: z.string().trim().min(1),
    /**
     * Set by agent-driven saves (MCP cron) to the workspace the proposing session ran in. Fire time
     * resolves both through `realpath` and skips unless the file is still inside it, so a symlink
     * created or retargeted after save cannot widen the agent's file authority. Absent for guards
     * the user wrote, which keep the user's own authority.
     */
    workspaceRoot: z.string().trim().min(1).optional()
  }),
  /** Proceed only when the shell command exits 0. */
  z.strictObject({
    type: z.literal('command'),
    // An embedded NUL makes Node throw synchronously at launch; reject it when the guard is saved.
    command: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.includes('\0'), 'Command must not contain a NUL character')
  })
])
export type TaskGuard = z.infer<typeof TaskGuardSchema>

/**
 * User approval record for a `command` guard. Written only through the
 * user-originated `ai.agent.task.approve_guard` command — never by agent-driven
 * paths (MCP cron) — and bound to the exact command string it approved.
 */
export const TaskGuardApprovalSchema = z.strictObject({
  /** Exact command string this approval covers; any edit requires re-approval. */
  command: z.string(),
  /** ISO timestamp of the user's approval. */
  approvedAt: z.string()
})
export type TaskGuardApproval = z.infer<typeof TaskGuardApprovalSchema>

export const ScheduledTaskEntitySchema = z.strictObject({
  id: z.string(),
  agentId: z.string(),
  name: z.string(),
  prompt: z.string(),
  /** Discriminated union — see TimeTriggerSchema for {cron|interval|once} shape. */
  trigger: TimeTriggerSchema,
  timeoutMinutes: z.number(),
  workspace: AgentSessionWorkspaceSourceSchema,
  /** Fire-time precondition; `always` runs every tick. */
  guard: TaskGuardSchema,
  /**
   * User approval for a `command` guard; null while pending (fires skip until
   * approved). Always null for non-command guards.
   */
  guardApproval: TaskGuardApprovalSchema.nullable(),
  /**
   * When true, every run starts from a fork of one bound conversation; otherwise
   * each run starts from empty context. Off by default.
   */
  reuseSession: z.boolean(),
  /** The bound conversation; null until the first run binds one (or while `reuseSession` is off). */
  reuseSessionId: z.string().nullable(),
  channelIds: z.array(z.string()).optional(),
  nextRun: z.string().nullable().optional(),
  lastRun: z.string().nullable().optional(),
  /** Live enable/disable flag — pause/resume flips this. */
  enabled: z.boolean(),
  /** Output-only state derived from the schedule and its execution history. */
  status: z.enum(['active', 'paused', 'completed', 'missed']),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type ScheduledTaskEntity = z.infer<typeof ScheduledTaskEntitySchema>
export type TaskRunSummary =
  | { status: 'queued' }
  | { status: 'running' }
  | { status: 'completed' | 'failed' | 'cancelled' | 'skipped'; finishedAt: string }
export type ScheduledTaskListItem = ScheduledTaskEntity & {
  /** Changes on unbind and rebind, even when the final session ID is unchanged. */
  reuseRevision: number
  runSummary: TaskRunSummary | null
}
/** Settled runs fired in the last 7 days, by outcome; `failed` includes interrupted runs, `missed` counts missed fires. */
export type TaskRecentOutcomes = { completed: number; failed: number; missed: number }
export type ScheduledTaskDetail = ScheduledTaskListItem & { recentOutcomes: TaskRecentOutcomes }

export const TaskRunLogEntitySchema = z.strictObject({
  id: z.string(),
  scheduleId: z.string(),
  sessionId: z.string().nullable().optional(),
  startedAt: z.string(),
  /** null while unfinished and for runs that never started (no queue-wait shown as duration). */
  durationMs: z.number().nullable(),
  /** Display outcomes. Queued runs are shown as running. */
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted', 'skipped', 'coalesced', 'missed']),
  trigger: AgentTaskRunTriggerSchema,
  /** Machine-readable reason for a skipped, coalesced, missed or unsuccessful run. */
  reasonCode: z.string().nullable(),
  /** How many due times a missed record covers. */
  missedCount: z.number().int().nullable(),
  result: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  /** Delivery state of the run's report; `none` when the run produced no report. */
  report: AgentTaskRunReportStateSchema,
  /** The conversation and message that received the report, while both exist. */
  reportSessionId: z.string().nullable(),
  reportMessageId: z.string().nullable()
})
export type TaskRunLogEntity = z.infer<typeof TaskRunLogEntitySchema>

/**
 * A run in the cross-task run list, with the task it belongs to. `unread` marks a
 * delivered report whose run notification the user has not read yet.
 */
export type AgentTaskRunListItem = TaskRunLogEntity & { taskName: string; agentId: string; unread: boolean }

/** One step of a run's retained session: a reply text or a tool call. */
export type AgentTaskRunProcessStep =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; input: string | null; failed: boolean }

/** What a run did, for "View run process". */
export type AgentTaskRunProcess = {
  steps: AgentTaskRunProcessStep[]
  /** When retention clears this process; null while the run is still active. */
  clearsAt: string | null
}

/** What the scheduled tasks page flags: unread reports per task and the runs in progress. */
export type AgentTaskRunAttention = {
  unread: Array<{ taskId: string; count: number }>
  /** `startedAt` is null while the run is queued. */
  running: Array<{ taskId: string; startedAt: string | null }>
}

// ============================================================================
// Agent update DTOs (derived via .pick() from AgentEntitySchema — Rule C)
// ============================================================================

/**
 * DTO for updating an existing agent. All fields are optional.
 *
 * `configuration` is itself a partial: callers send only the first-level keys
 * they intend to change, and AgentService shallow-merges them onto the latest
 * persisted configuration inside the write transaction. `prompt_overrides` merges per block.
 * Other nested values such as `env_vars` replace as a whole.
 * An explicitly present `undefined` removes a key; omission preserves it.
 */
export const UpdateAgentSchema = AgentEntitySchema.pick(AGENT_MUTABLE_FIELDS)
  .partial()
  .extend({
    // Nullable overrides of the picked columns: `null` clears the tier so the
    // runtime falls back to the main model (unset is the default state).
    planModel: UniqueModelIdSchema.nullable().optional(),
    smallModel: UniqueModelIdSchema.nullable().optional(),
    /** Set the same model on this Agent's conversation in the same transaction. */
    modelSessionId: z.string().min(1).optional(),
    localRuntime: UpdateLocalAgentBindingSchema.refine(
      ({ env, clearEnvironment }) =>
        !Object.keys(env ?? {}).some(isSensitiveKey) && !clearEnvironment?.some(isSensitiveKey),
      { path: ['env'], error: 'Use the local Agent settings command for protected environment values' }
    ).optional(),
    configuration: AgentConfigurationSchema.partial()
      .extend({
        prompt_overrides: AgentPromptOverridesPatchSchema.optional()
      })
      .optional(),
    /** Validation basis for `configuration.reasoning_effort` normalization: the model the caller is actually steering (a session-level override when set). Omitted falls back to the agent's (possibly patched) model (cherry-pr-review inv_98911732422a84bf). */
    reasoningValidationModelId: UniqueModelIdSchema.optional(),
    /**
     * Per-skill enablement changes for this agent. Omitted means "leave skills
     * unchanged"; an empty array is a no-op. The server applies each update
     * without replacing unrelated skill rows.
     */
    skillUpdates: AgentSkillUpdateListSchema.optional()
  })
export type UpdateAgentDto = z.infer<typeof UpdateAgentSchema>

// Agent creation and task command schemas live on IpcApi (`ai.agent.*` in
// `@shared/ipc/schemas/ai`) because those mutations have non-database effects.

// ============================================================================
// Common query types
// ============================================================================

export const ListQuerySchema = z.strictObject({
  page: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(500).optional()
})
export type ListQuery = z.infer<typeof ListQuerySchema>

export const ListTasksQuerySchema = ListQuerySchema.extend({
  status: z
    .union([ScheduledTaskEntitySchema.shape.status, z.array(ScheduledTaskEntitySchema.shape.status).min(1)])
    .optional(),
  sortBy: z.enum(['createdAt', 'nextRun']).optional()
})
export type ListTasksQuery = z.infer<typeof ListTasksQuerySchema>

export const ListAgentTaskRunsQuerySchema = ListQuerySchema.extend({
  filter: AgentTaskRunFilterSchema.optional(),
  taskId: z.string().min(1).optional(),
  includeRunId: z.string().min(1).optional()
})
export type ListAgentTaskRunsQuery = z.infer<typeof ListAgentTaskRunsQuerySchema>

export const AGENTS_DEFAULT_PAGE = 1
export const AGENTS_DEFAULT_LIMIT = 100
export const AGENTS_MAX_LIMIT = 500

/**
 * Query parameters for `GET /agents`.
 * - `search` LIKEs against `name` OR `description` (case-insensitive,
 *   wildcards in the raw input are escaped server-side), including the localized
 *   builtin Cherry Assistant fallback when its stored description is blank.
 */
export const ListAgentsQuerySchema = z.strictObject({
  ids: z.array(z.string().min(1)).min(1).max(AGENTS_MAX_LIMIT).optional(),
  /** Only the builtin agent holding this role, which has no fixed ID except Support's. */
  builtinRole: z.enum(BUILTIN_AGENT_ROLE).optional(),
  /** `true` lists only trashed agents; omitted/false lists active agents. */
  inTrash: z.boolean().optional(),
  /** Free-text match against name OR description, including builtin fallback text (case-insensitive LIKE). */
  search: z.string().trim().min(1).optional(),
  /** Positive integer, defaults to {@link AGENTS_DEFAULT_PAGE}. */
  page: z.int().positive().default(AGENTS_DEFAULT_PAGE),
  /** Positive integer, max {@link AGENTS_MAX_LIMIT}, defaults to {@link AGENTS_DEFAULT_LIMIT}. */
  limit: z.int().positive().max(AGENTS_MAX_LIMIT).default(AGENTS_DEFAULT_LIMIT)
})
export type ListAgentsQueryParams = z.input<typeof ListAgentsQuerySchema>
export type ListAgentsQuery = z.output<typeof ListAgentsQuerySchema>

// ============================================================================
// API Schema definitions
// ============================================================================

/** Activity of one Agent: its own sessions, task runs and recent token use only. */
export interface AgentStats {
  /** Ordinary conversations, excluding scheduled-task runs and deleted sessions. */
  sessionCount: number
  /** Runs of this Agent's scheduled tasks started in the last 7 days (rolling). */
  recentTaskRunCount: number
  /** Tokens attributed to this Agent over the last 7 days (rolling). */
  recentTokens: number
}

export type AgentSchemas = {
  /** List all agents. Creation is a mixed filesystem + DB command on IpcApi (`ai.agent.create`). */
  '/agents': {
    GET: {
      query?: ListAgentsQueryParams
      response: OffsetPaginationResponse<AgentEntity>
    }
  }

  /** Get or update a specific agent. Deletion is a mixed DB/runtime command on IpcApi. */
  '/agents/:agentId': {
    GET: {
      params: { agentId: string }
      response: AgentEntity
    }
    PATCH: {
      params: { agentId: string }
      body: UpdateAgentDto
      response: AgentEntity
    }
  }

  /** Usage overview of one Agent, for its profile. */
  '/agents/:agentId/stats': {
    GET: {
      params: { agentId: string }
      response: AgentStats
    }
  }

  /** List scheduled tasks across every agent (settings overview, paginated) */
  '/agent-tasks': {
    GET: {
      query?: ListTasksQuery
      response: OffsetPaginationResponse<ScheduledTaskListItem>
    }
  }

  /** Page task runs by descending start time, using scheduled time until a run starts. */
  '/agent-task-runs': {
    GET: {
      query?: ListAgentTaskRunsQuery
      response: OffsetPaginationResponse<AgentTaskRunListItem>
    }
  }

  /** The steps of a run's retained session; background sessions are not readable through session endpoints. */
  '/agent-task-runs/:runId/process': {
    GET: {
      params: { runId: string }
      response: AgentTaskRunProcess
    }
  }

  '/agent-task-runs/attention': {
    GET: {
      response: AgentTaskRunAttention
    }
  }

  /** Tasks whose runs report to a conversation they are bound to, for that conversation's status */
  '/agent-task-conversations': {
    GET: {
      response: ScheduledTaskEntity[]
    }
  }

  /** Get a scheduled task without requiring its owning Agent in the route */
  '/agent-tasks/:taskId': {
    GET: {
      params: { taskId: string }
      response: ScheduledTaskDetail
    }
  }

  /** How many conversations deleting the task with its related conversations would remove */
  '/agent-tasks/:taskId/related-conversations': {
    GET: {
      params: { taskId: string }
      response: { count: number }
    }
  }

  /** List tasks for an agent (mutations live on IpcApi `ai.agent.task.*`) */
  '/agents/:agentId/tasks': {
    GET: {
      params: { agentId: string }
      query?: ListQuery
      response: OffsetPaginationResponse<ScheduledTaskEntity> & { activeTotal: number }
    }
  }

  /** Get a specific task */
  '/agents/:agentId/tasks/:taskId': {
    GET: {
      params: { agentId: string; taskId: string }
      response: ScheduledTaskEntity
    }
  }

  /** List run logs for a specific task (paginated) */
  '/agents/:agentId/tasks/:taskId/logs': {
    GET: {
      params: { agentId: string; taskId: string }
      query?: ListQuery
      response: OffsetPaginationResponse<TaskRunLogEntity>
    }
  }
} & OrderEndpoints<'/agents'>
