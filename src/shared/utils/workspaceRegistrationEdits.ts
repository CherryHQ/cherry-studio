import type { AgentWorkspaceEntity, UpdateAgentWorkspaceDto } from '@shared/data/api/schemas/agentWorkspaces'

/** A duplicate registration returns the saved row. Suggestions must never overwrite it. */
export function workspaceRegistrationEdits(
  workspace: AgentWorkspaceEntity,
  editedName: string | undefined,
  editedIcon: string | null | undefined
): UpdateAgentWorkspaceDto {
  const patch: UpdateAgentWorkspaceDto = {}
  if (editedName && editedName !== workspace.name) patch.name = editedName
  if (editedIcon !== undefined && editedIcon !== (workspace.icon ?? null)) patch.icon = editedIcon
  return patch
}
