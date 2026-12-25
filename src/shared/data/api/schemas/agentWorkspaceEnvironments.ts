/**
 * Agent workspace environment domain schema definitions.
 *
 * Represents a host-owned isolated execution directory provisioned by a plugin
 * (such as a Git worktree) under an `agent_workspace`.
 */

import * as z from 'zod'

export const AgentWorkspaceEnvironmentEntitySchema = z.strictObject({
  id: z.string(),
  workspaceId: z.string().nullable(),
  name: z.string(),
  path: z.string(),
  pluginId: z.string(),
  provisionerId: z.string(),
  releasedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type AgentWorkspaceEnvironmentEntity = z.infer<typeof AgentWorkspaceEnvironmentEntitySchema>
