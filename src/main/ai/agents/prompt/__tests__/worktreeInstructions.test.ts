import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import { buildWorktreeContextInstructions, resolveSessionWorktreeContext } from '../worktreeInstructions'

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeSession(overrides: Partial<AgentSessionEntity> = {}): AgentSessionEntity {
  return {
    id: 'session-1',
    agentId: 'agent-1',
    name: 'Session',
    isNameManuallyEdited: false,
    workspaceId: 'ws-1',
    workspace: {
      id: 'ws-1',
      name: 'repo (cherry/test)',
      path: '/tmp/wt/repo-123/cherry-test-abcd',
      type: AGENT_WORKSPACE_TYPE.WORKTREE,
      orderKey: 'a0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    worktree: {
      workspaceId: 'ws-1',
      parentWorkspaceId: 'parent-1',
      repoCommonDir: '/tmp/repo/.git',
      branch: 'cherry/test',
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

describe('worktreeInstructions', () => {
  it('returns undefined for user and system workspaces', () => {
    const userSession = makeSession({
      workspace: { ...makeSession().workspace, type: AGENT_WORKSPACE_TYPE.USER },
      worktree: undefined
    })
    expect(resolveSessionWorktreeContext(userSession)).toBeUndefined()
  })

  it('includes branch, baseRef, parent path warning, node_modules hint, and conditional .gitmodules warning', async () => {
    const wtDir = await mkdtemp(path.join(os.tmpdir(), 'cherry-wt-prompt-'))
    tempDirs.push(wtDir)

    vi.spyOn(agentWorkspaceService, 'getById').mockReturnValue({
      id: 'parent-1',
      name: 'repo',
      path: '/repos/source-checkout',
      type: AGENT_WORKSPACE_TYPE.USER,
      orderKey: 'a0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })

    const session = makeSession({
      workspace: { ...makeSession().workspace, path: wtDir }
    })

    const withoutSubmodules = resolveSessionWorktreeContext(session)
    expect(withoutSubmodules).toContain('cherry/test')
    expect(withoutSubmodules).toContain('main')
    expect(withoutSubmodules).toContain('/repos/source-checkout')
    expect(withoutSubmodules).toContain('node_modules')
    expect(withoutSubmodules).not.toContain('.gitmodules')

    await writeFile(path.join(wtDir, '.gitmodules'), '[submodule "sub"]\n')
    const withSubmodules = resolveSessionWorktreeContext(session)
    expect(withSubmodules).toContain('.gitmodules')

    expect(
      buildWorktreeContextInstructions({
        branch: 'feat/x',
        baseRef: 'develop',
        parentWorkspacePath: null,
        hasSubmodules: false
      })
    ).toContain('Keep all edits scoped')
  })
})
