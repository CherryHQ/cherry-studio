import * as z from 'zod'

import type * as AgentProtocol from '@cherrystudio/protocol/domain/agent-session'
import { AGENT_MEMORY_MAX_WRITE_CHARS } from '@shared/ai/agentMemory'
import { AgentTypeSchema } from '@shared/data/api/schemas/agents'
import { AgentSessionEntitySchema, SessionNameEntitySchema } from '@shared/data/api/schemas/agentSessions'
import { AgentWorkspaceEnvironmentEntitySchema } from '@shared/data/api/schemas/agentWorkspaceEnvironments'
import { UniqueModelIdSchema } from '@shared/data/types/model'

import { defineRoute } from '../define'
import { CherryIpColorSchema, CherryIpOutfitIdSchema, ImageBytesSchema } from './entityImage'

/**
 * Agent Filesystem IPC — read-only access to the identity/memory files that live
 * in the per-agent data directory (`Data/Agents/<agentId>/`). The renderer only
 * ever receives fixed, known files; the handler never accepts a path.
 */
export const AgentMemoryFileKeySchema = z.enum(['soul', 'user', 'fact', 'journal'])
export type AgentMemoryFileKey = z.infer<typeof AgentMemoryFileKeySchema>

export const AgentMemoryFileSchema = z.object({
  key: AgentMemoryFileKeySchema,
  /** File name only, e.g. `FACT.md` — never a full path chosen by the caller. */
  name: z.string(),
  /** Absolute path for display/copy. Derived main-side from the agent id. */
  path: z.string(),
  exists: z.boolean(),
  size: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
  /** Opaque revision (`size:mtimeMs`, or `missing`); saves must present the version they loaded. */
  version: z.string(),
  content: z.string(),
  /** True when only part of an oversized file is returned. */
  truncated: z.boolean()
})
export type AgentMemoryFile = z.infer<typeof AgentMemoryFileSchema>

export const AgentMemorySnapshotSchema = z.object({
  directory: z.string(),
  files: z.array(AgentMemoryFileSchema)
})
export type AgentMemorySnapshot = z.infer<typeof AgentMemorySnapshotSchema>

const AgentIdInputSchema = z.strictObject({ agentId: z.string().min(1).max(200) })

/** An Agent's prompt-relevant settings as currently edited; `agentId` is absent while creating one. */
export const AgentSystemPromptDraftSchema = z.strictObject({
  agentId: z.string().min(1).max(200).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  agentType: AgentTypeSchema.optional(),
  claudeCodeNativePromptEnabled: z.boolean().optional(),
  instructions: z.string(),
  /** As `configuration.language`: a label, `null` for none, absent to follow the global setting. */
  language: z.string().nullable().optional(),
  skillIds: z.array(z.string()),
  disabledTools: z.array(z.string()),
  knowledgeBaseIds: z.array(z.string())
})
export type AgentSystemPromptDraft = z.infer<typeof AgentSystemPromptDraftSchema>

const AgentPromptInstructionsDraftSchema = AgentSystemPromptDraftSchema.pick({
  agentId: true,
  sessionId: true,
  instructions: true
}).extend({ modelId: UniqueModelIdSchema.nullable() })
export type AgentPromptInstructionsDraft = z.infer<typeof AgentPromptInstructionsDraftSchema>

/** `guidance` blocks may be replaced per Agent; `live` and `setting` blocks follow data and settings. */
export const AgentPromptBlockSchema = z.object({
  key: z.string(),
  kind: z.enum(['guidance', 'instructions', 'live', 'setting']),
  text: z.string()
})
export type AgentPromptBlockPreview = z.infer<typeof AgentPromptBlockSchema>

/** The full system prompt as generated blocks, in the order the runtime sends them. */
export const AgentSystemPromptPreviewSchema = z.object({
  blocks: z.array(AgentPromptBlockSchema),
  /** A built-in Agent's own prompt, which applies while it has no instructions of its own. */
  builtinInstructions: z.string().optional()
})
export type AgentSystemPromptPreview = z.infer<typeof AgentSystemPromptPreviewSchema>

const IdSchema = z.string().min(1).max(200)

const WorkspaceEnvironmentReleaseRiskSchema = z.object({
  messageKey: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional()
}) satisfies z.ZodType<AgentProtocol.WorkspaceEnvironmentReleaseRisk>

const WorkspaceEnvironmentReleaseOptionSchema = z.object({
  id: z.string(),
  labelKey: z.string(),
  defaultChecked: z.boolean()
}) satisfies z.ZodType<AgentProtocol.WorkspaceEnvironmentReleaseOption>

export const WorkspaceEnvironmentProgressSchema = z.object({
  stageKey: z.string(),
  logLine: z.string().max(512).optional(),
  warningKey: z.string().optional(),
  completed: z.number().optional(),
  total: z.number().optional()
}) satisfies z.ZodType<AgentProtocol.WorkspaceEnvironmentProgress>
export type WorkspaceEnvironmentProgress = z.infer<typeof WorkspaceEnvironmentProgressSchema>

export const agentRequestSchemas = {
  'agent.set_avatar': defineRoute({
    input: z.strictObject({
      agentId: z.string().min(1).max(200),
      avatar: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('image'), data: ImageBytesSchema }),
        z.strictObject({ kind: z.literal('emoji'), emoji: z.emoji() }),
        z.strictObject({
          kind: z.literal('preset'),
          preset: CherryIpOutfitIdSchema,
          color: CherryIpColorSchema.optional()
        }),
        z.strictObject({ kind: z.literal('default') })
      ])
    }),
    output: z.void()
  }),
  'agent.memory.read': defineRoute({
    input: AgentIdInputSchema,
    output: AgentMemorySnapshotSchema
  }),
  'agent.memory.write': defineRoute({
    input: AgentIdInputSchema.extend({
      key: AgentMemoryFileKeySchema,
      content: z.string().max(AGENT_MEMORY_MAX_WRITE_CHARS),
      /** The `version` returned when the editor loaded the file. */
      expectedVersion: z.string()
    }),
    output: AgentMemoryFileSchema
  }),
  'agent.memory.open_folder': defineRoute({
    input: AgentIdInputSchema,
    output: z.void()
  }),
  /** The editable and inspectable system prompt blocks for this draft. */
  'agent.system_prompt.preview': defineRoute({
    input: AgentSystemPromptDraftSchema,
    output: AgentSystemPromptPreviewSchema
  }),
  'agent.system_prompt.resolve_instructions': defineRoute({
    input: AgentPromptInstructionsDraftSchema,
    output: z.string()
  }),
  /** Plugin provisioners that can provision an isolated environment from this user workspace. */
  'agent.workspace.environment.list_provisioners': defineRoute({
    input: z.strictObject({ workspaceId: IdSchema }),
    output: z.array(z.object({ pluginId: z.string(), provisionerId: z.string(), labelKey: z.string() }))
  }),
  /** Project-level default isolated environment for new sessions in this workspace, if a plugin selects one. */
  'agent.workspace.environment.get_project_default': defineRoute({
    input: z.strictObject({ workspaceId: IdSchema }),
    output: z
      .object({
        pluginId: z.string(),
        provisionerId: z.string(),
        labelKey: z.string(),
        options: z.json()
      })
      .nullable()
  }),
  /** Persist the workspace-mode choice made above a new-session composer as the project default. */
  'agent.workspace.environment.set_project_default': defineRoute({
    input: z.strictObject({
      workspaceId: IdSchema,
      selection: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('current') }),
        z.strictObject({
          kind: z.literal('provision'),
          pluginId: z.string().min(1),
          provisionerId: z.string().min(1),
          options: z.json()
        })
      ])
    }),
    output: z.void()
  }),
  /** Unreleased environments created under this user workspace. */
  'agent.workspace.environment.list_by_workspace': defineRoute({
    input: z.strictObject({ workspaceId: IdSchema }),
    output: z.object({
      workspacePath: z.string(),
      environments: z.array(AgentWorkspaceEnvironmentEntitySchema)
    })
  }),
  /** Bind or clear an unreleased environment on an empty session without changing its workspace. */
  'agent.workspace.environment.set_session_environment': defineRoute({
    input: z.strictObject({
      sessionId: IdSchema,
      environmentId: IdSchema.nullable()
    }),
    output: AgentSessionEntitySchema
  }),
  /** Provision a workspace environment and create (or bind an empty) session to it; `operationId` keys progress and `cancel`. */
  'agent.workspace.environment.create_session': defineRoute({
    input: z.strictObject({
      operationId: IdSchema,
      sessionId: IdSchema.optional(),
      agentId: IdSchema,
      name: SessionNameEntitySchema,
      model: UniqueModelIdSchema.nullable().optional(),
      workspaceId: IdSchema,
      pluginId: IdSchema,
      provisionerId: IdSchema,
      options: z.json()
    }),
    output: AgentSessionEntitySchema
  }),
  'agent.workspace.environment.cancel': defineRoute({
    input: z.strictObject({ operationId: IdSchema }),
    output: z.object({ cancelled: z.boolean() })
  }),
  /** Fast, non-blocking release eligibility check (no plugin VCS inspection). */
  'agent.workspace.environment.get_release_state': defineRoute({
    input: z.strictObject({ environmentId: IdSchema, excludeSessionId: IdSchema.optional() }),
    output: z.object({
      available: z.boolean(),
      inUse: z.boolean(),
      pluginId: z.string()
    })
  }),
  /** `excludeSessionId` names a session about to be deleted so it does not count as using the environment. */
  'agent.workspace.environment.inspect_release': defineRoute({
    input: z.strictObject({ environmentId: IdSchema, excludeSessionId: IdSchema.optional() }),
    output: z.object({
      available: z.boolean(),
      inUse: z.boolean(),
      pluginId: z.string(),
      risks: z.array(WorkspaceEnvironmentReleaseRiskSchema),
      options: z.array(WorkspaceEnvironmentReleaseOptionSchema)
    })
  }),
  /** Schedule non-blocking background cleanup for an unreferenced environment; failures emit `cleanup_failed`. */
  'agent.workspace.environment.release_async': defineRoute({
    input: z.strictObject({ environmentId: IdSchema }),
    output: z.void()
  }),
  /**
   * `keepFiles` stops tracking the environment and leaves its directory. Otherwise the
   * provisioner removes it; `force` confirms the risks shown by `inspect_release` or
   * overrides a failed background cleanup (revalidating `confirmedRisks` when provided,
   * and permitting uninspected forced removal only when `allowUninspectedForce` is set).
   */
  'agent.workspace.environment.release': defineRoute({
    input: z.strictObject({
      environmentId: IdSchema,
      keepFiles: z.boolean(),
      force: z.boolean(),
      options: z.record(z.string(), z.boolean()),
      confirmedRisks: z.array(WorkspaceEnvironmentReleaseRiskSchema).optional(),
      allowUninspectedForce: z.boolean().optional()
    }),
    output: z.void()
  })
}

export interface WorkspaceEnvironmentCleanupFailedEvent {
  readonly environmentId: string
  readonly name: string
  readonly path: string
  readonly pluginId: string
  readonly reason: 'risks' | 'timeout' | 'error'
  readonly risks?: readonly AgentProtocol.WorkspaceEnvironmentReleaseRisk[]
  readonly errorMessage?: string
}

export type AgentEventSchemas = {
  'agent.workspace.cleanup_changed': void
  'agent.workspace.environment.progress': { operationId: string; progress: WorkspaceEnvironmentProgress }
  'agent.workspace.environment.changed': { workspaceId: string }
  'agent.workspace.environment.cleanup_failed': WorkspaceEnvironmentCleanupFailedEvent
}
