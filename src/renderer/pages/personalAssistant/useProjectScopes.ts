import { useCallback } from 'react'

import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import type { ProjectScope } from '@shared/data/api/schemas/personalAssistant'

const emptyProjects: ProjectScope[] = []

export function useProjectScopes(enabled = true) {
  const { data, error, isLoading, refetch } = useQuery('/pa/scopes', {
    enabled,
    swrOptions: { revalidateOnMount: true }
  })
  const refresh = useCallback(async () => {
    await refetch()
  }, [refetch])
  useDataChange(enabled ? '/pa/scopes' : [], () => void refresh())

  return { projects: data ?? emptyProjects, isLoading, error, refresh }
}

type NamedWorkspace = Pick<ProjectScope, 'name' | 'workspaceId'>

export function workspaceLabel(workspace: NamedWorkspace, workspaces: readonly NamedWorkspace[]): string {
  const name = workspace.name.trim().toLowerCase()
  const matches = workspaces.filter((item) => item.name.trim().toLowerCase() === name)
  if (matches.length < 2) return workspace.name

  const shortId = workspace.workspaceId.slice(-8)
  const id = matches.some((item) => item.workspaceId !== workspace.workspaceId && item.workspaceId.endsWith(shortId))
    ? workspace.workspaceId
    : shortId
  return `${workspace.name} · #${id}`
}
