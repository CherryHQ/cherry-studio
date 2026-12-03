import { describe, expect, it } from 'vitest'

import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

import { createSessionWorkdirDisplayMaps, getSessionWorkdirGroupId } from '../sessionListHelpers'

function makeWorkspace(overrides: Partial<AgentWorkspaceEntity> = {}): AgentWorkspaceEntity {
  return {
    id: 'ws-parent',
    name: 'cherry-studio',
    path: '/repos/cherry-studio',
    type: 'user',
    orderKey: 'a',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function makeWorktreeSession(overrides: Partial<AgentSessionEntity> = {}): AgentSessionEntity {
  return {
    id: 'session-wt-1',
    agentId: 'agent-1',
    name: 'Isolated task',
    isNameManuallyEdited: true,
    workspaceId: 'ws-wt-1',
    workspace: {
      id: 'ws-wt-1',
      name: 'cherry-studio (cherry/fix)',
      path: '/home/.cherrystudio/worktrees/cherry-123/cherry-fix-abcd',
      type: 'worktree',
      orderKey: 'b',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    worktree: {
      workspaceId: 'ws-wt-1',
      parentWorkspaceId: 'ws-parent',
      repoCommonDir: '/repos/cherry-studio/.git',
      branch: 'cherry/fix',
      baseRef: 'main',
      branchCreatedByCherry: true,
      includeFiles: [],
      removedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    orderKey: 'a0',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('sessionListHelpers worktree grouping', () => {
  it('groups worktree sessions under their parent user workspace without creating a separate worktree group', () => {
    const parentWorkspace = makeWorkspace()
    const directSession = makeWorktreeSession({
      id: 'session-direct',
      workspaceId: parentWorkspace.id,
      workspace: parentWorkspace,
      worktree: undefined
    })
    const worktreeSession = makeWorktreeSession()

    const maps = createSessionWorkdirDisplayMaps(
      [directSession, worktreeSession],
      [parentWorkspace, worktreeSession.workspace]
    )

    expect(getSessionWorkdirGroupId(worktreeSession, maps)).toBe(getSessionWorkdirGroupId(directSession, maps))
    expect(maps.workspaceIdByGroupId.get(getSessionWorkdirGroupId(worktreeSession, maps))).toBe(parentWorkspace.id)
    expect([...maps.labelByGroupId.values()]).toEqual(['cherry-studio'])
  })

  it('falls back cleanly when the parent workspace was deleted', () => {
    const orphanWorktreeSession = makeWorktreeSession({
      worktree: {
        ...makeWorktreeSession().worktree!,
        parentWorkspaceId: null
      }
    })

    const maps = createSessionWorkdirDisplayMaps([orphanWorktreeSession], [])
    const groupId = getSessionWorkdirGroupId(orphanWorktreeSession, maps)
    expect(maps.pathByGroupId.get(groupId)).toBe(orphanWorktreeSession.workspace.path)
  })
})
