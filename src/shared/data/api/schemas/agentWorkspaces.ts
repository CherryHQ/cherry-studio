import * as z from 'zod'

import type { OrderEndpoints } from './_endpointHelpers'

export const AgentWorkspaceNameSchema = z.string().trim().min(1)
export const AgentWorkspacePathSchema = z.string().min(1)
/**
 * `derived` workspaces are provisioned from a user workspace by a plugin (for
 * example an isolated copy). They are hidden from workspace selectors and their
 * sessions group under the parent workspace.
 */
export const AGENT_WORKSPACE_TYPES = ['user', 'system', 'derived'] as const
export type AgentWorkspaceType = (typeof AGENT_WORKSPACE_TYPES)[number]
export const AGENT_WORKSPACE_TYPE = {
  USER: 'user',
  SYSTEM: 'system',
  DERIVED: 'derived'
} as const satisfies Record<string, AgentWorkspaceType>
export const AgentWorkspaceTypeSchema = z.enum(AGENT_WORKSPACE_TYPES)

/**
 * `user` points a session at an existing registered workspace: a user workspace,
 * or a derived workspace whose directory has not been released.
 */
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

export const AgentDerivedWorkspaceInfoSchema = z.strictObject({
  /** Null once the parent workspace row is deleted. */
  parentId: z.string().nullable(),
  /** `<pluginId>:<provisionerId>` that provisioned the directory and owns its release. */
  origin: z.string(),
  /** Set once the directory has been released; sessions keep the row read-only. */
  releasedAt: z.string().nullable()
})
export type AgentDerivedWorkspaceInfo = z.infer<typeof AgentDerivedWorkspaceInfoSchema>

export const AgentWorkspaceEntitySchema = z.strictObject({
  id: z.string(),
  name: AgentWorkspaceNameSchema,
  path: AgentWorkspacePathSchema,
  type: AgentWorkspaceTypeSchema,
  /** Present only when `type` is `derived`. */
  derived: AgentDerivedWorkspaceInfoSchema.optional(),
  orderKey: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type AgentWorkspaceEntity = z.infer<typeof AgentWorkspaceEntitySchema>

export const UpdateAgentWorkspaceSchema = AgentWorkspaceEntitySchema.pick({ name: true })
export type UpdateAgentWorkspaceDto = z.infer<typeof UpdateAgentWorkspaceSchema>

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
