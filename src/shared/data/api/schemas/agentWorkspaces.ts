import * as z from 'zod'

import type { OrderEndpoints } from './_endpointHelpers'

export const AgentWorkspaceNameSchema = z.string().trim().min(1)
export const AgentWorkspacePathSchema = z.string().min(1)
export const AGENT_WORKSPACE_TYPES = ['user', 'system', 'worktree'] as const
export type AgentWorkspaceType = (typeof AGENT_WORKSPACE_TYPES)[number]
export const AGENT_WORKSPACE_TYPE = {
  USER: 'user',
  SYSTEM: 'system',
  WORKTREE: 'worktree'
} as const satisfies Record<string, AgentWorkspaceType>
export const AgentWorkspaceTypeSchema = z.enum(AGENT_WORKSPACE_TYPES)

export const AgentSessionWorkspaceSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('user'),
    workspaceId: z.string().min(1)
  }),
  z.strictObject({
    type: z.literal('system')
  })
])
export type AgentSessionWorkspaceSource = z.infer<typeof AgentSessionWorkspaceSourceSchema>

export const WorktreeWorkspaceSourceSchema = z.strictObject({
  type: z.literal('worktree'),
  parentWorkspaceId: z.string().min(1),
  branch: z.string().trim().min(1).optional(),
  baseRef: z.string().trim().min(1).optional(),
  operationId: z.string().min(1).optional()
})
export type WorktreeWorkspaceSource = z.infer<typeof WorktreeWorkspaceSourceSchema>

export const CreateAgentSessionWorkspaceSourceSchema = z.discriminatedUnion('type', [
  ...AgentSessionWorkspaceSourceSchema.options,
  WorktreeWorkspaceSourceSchema
])
export type CreateAgentSessionWorkspaceSource = z.infer<typeof CreateAgentSessionWorkspaceSourceSchema>

export const AgentWorkspaceEntitySchema = z.strictObject({
  id: z.string(),
  name: AgentWorkspaceNameSchema,
  path: AgentWorkspacePathSchema,
  type: AgentWorkspaceTypeSchema,
  orderKey: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type AgentWorkspaceEntity = z.infer<typeof AgentWorkspaceEntitySchema>

export const UpdateAgentWorkspaceSchema = AgentWorkspaceEntitySchema.pick({ name: true })
export type UpdateAgentWorkspaceDto = z.infer<typeof UpdateAgentWorkspaceSchema>

export const AgentWorkspaceWorktreeEntitySchema = z.strictObject({
  workspaceId: z.string(),
  parentWorkspaceId: z.string().nullable(),
  repoCommonDir: z.string().min(1),
  branch: z.string().min(1),
  baseRef: z.string().min(1),
  branchCreatedByCherry: z.boolean(),
  includeFiles: z.array(z.string()),
  removedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type AgentWorkspaceWorktreeEntity = z.infer<typeof AgentWorkspaceWorktreeEntitySchema>

export interface AgentWorkspaceReferenceItem {
  id: string
  name: string
}

export interface AgentWorkspaceReferenceList {
  items: AgentWorkspaceReferenceItem[]
  total: number
}

export interface AgentWorkspaceReferences {
  sessions: AgentWorkspaceReferenceList
  channels: AgentWorkspaceReferenceList
  tasks: AgentWorkspaceReferenceList
}

export type AgentWorkspaceSchemas = {
  '/agent-workspaces': {
    GET: {
      response: AgentWorkspaceEntity[]
    }
  }

  '/agent-workspaces/:workspaceId': {
    GET: {
      params: { workspaceId: string }
      response: AgentWorkspaceEntity
    }
    PATCH: {
      params: { workspaceId: string }
      body: UpdateAgentWorkspaceDto
      response: AgentWorkspaceEntity
    }
  }

  /** List sessions and resource configurations that reference a user workspace. */
  '/agent-workspaces/:workspaceId/references': {
    GET: {
      params: { workspaceId: string }
      response: AgentWorkspaceReferences
    }
  }
} & OrderEndpoints<'/agent-workspaces'>
