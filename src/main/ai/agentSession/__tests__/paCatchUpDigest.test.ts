import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { personalAssistantHandlers } from '@data/api/handlers/personalAssistant'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import { buildPaCatchUpDigest } from '../paCatchUpDigest'

const execFileAsync = promisify(execFile)

async function runGit(cwd: string, args: readonly string[], extraEnv?: Record<string, string>) {
  await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv
    }
  })
}

describe('paCatchUpDigest', () => {
  setupTestDatabase()
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'pa-catchup-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('returns totalItems === 0 when Global PA is unbound or has no pending items or project updates', async () => {
    const emptyDigest = await buildPaCatchUpDigest()
    expect(emptyDigest.totalItems).toBe(0)
    expect(emptyDigest.unmergedWorktrees).toEqual([])
    expect(emptyDigest.stalledWorks).toEqual([])
    expect(emptyDigest.projectUpdates).toEqual([])

    // Also verify clean repo with no commits since future timestamp stays silent.
    await runGit(root, ['init', '-b', 'main'])
    await writeFile(path.join(root, 'index.ts'), 'export const ok = true\n')
    await runGit(root, ['add', '.'])
    await runGit(root, ['commit', '-m', 'chore: baseline'], {
      GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z'
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(root, { name: 'Clean Repo' })
    personalAssistantService.enableProject({ workspaceId: workspace.id })

    const since = Date.parse('2026-01-01T00:00:00Z')
    expect(await personalAssistantHandlers['/pa/catch-up'].GET({ query: { since } })).toMatchObject({
      since,
      totalItems: 0,
      projectUpdates: []
    })
  })

  it('aggregates unmerged worktrees, stalled/awaiting works, and active project external Git changes', async () => {
    await runGit(root, ['init', '-b', 'feat/work'])
    await writeFile(path.join(root, 'app.ts'), 'export const v = 1\n')
    await runGit(root, ['add', '.'])
    await runGit(root, ['commit', '-m', 'feat: external commit'], {
      GIT_AUTHOR_DATE: '2026-06-15T12:00:00Z',
      GIT_COMMITTER_DATE: '2026-06-15T12:00:00Z'
    })
    await writeFile(path.join(root, 'notes.md'), 'dirty working tree\n')

    const workspace = agentWorkspaceService.findOrCreateByPath(root, { name: 'Active Repo' })
    personalAssistantService.enableProject({ workspaceId: workspace.id })

    const mockWorks: WorkCardData[] = [
      {
        workRef: 'W-wt-unmerged',
        workspaceId: workspace.id,
        revision: 1,
        title: 'Refactor auth',
        owner: 'Cherry Assistant',
        status: 'completed',
        artifacts: [],
        worktree: {
          environmentId: 'env-1',
          sessionId: 'sess-1',
          path: '/tmp/wt-1',
          branch: 'pa/refactor-auth',
          releasedAt: null
        },
        createdAt: 1000
      },
      {
        workRef: 'W-wt-released',
        workspaceId: workspace.id,
        revision: 1,
        title: 'Already merged worktree',
        owner: 'Cherry Assistant',
        status: 'completed',
        artifacts: [],
        worktree: {
          environmentId: 'env-2',
          sessionId: 'sess-2',
          path: '/tmp/wt-2',
          branch: 'pa/merged',
          releasedAt: 2000
        },
        createdAt: 1100
      },
      {
        workRef: 'W-stalled',
        workspaceId: workspace.id,
        revision: 1,
        title: 'Long running build',
        owner: 'Cherry Assistant',
        status: 'running',
        stalled: true,
        artifacts: [],
        createdAt: 1200
      },
      {
        workRef: 'W-approval',
        revision: 1,
        title: 'Deploy staging',
        owner: 'Cherry Assistant',
        status: 'blocked',
        blocker: 'awaiting_approval',
        artifacts: [],
        createdAt: 1300
      },
      {
        workRef: 'W-normal-done',
        revision: 1,
        title: 'Normal finished task',
        owner: 'Cherry Assistant',
        status: 'completed',
        artifacts: [],
        createdAt: 1400
      }
    ]
    vi.spyOn(assistantPublicationService, 'works').mockReturnValue(mockWorks)

    const since = Date.parse('2026-06-01T00:00:00Z')
    const digest = await buildPaCatchUpDigest(since)

    expect(digest.since).toBe(since)
    expect(digest.unmergedWorktrees).toEqual([
      {
        workRef: 'W-wt-unmerged',
        workspaceId: workspace.id,
        title: 'Refactor auth',
        status: 'completed',
        createdAt: 1000
      }
    ])
    expect(digest.stalledWorks).toEqual([
      {
        workRef: 'W-stalled',
        workspaceId: workspace.id,
        title: 'Long running build',
        status: 'running',
        createdAt: 1200
      },
      {
        workRef: 'W-approval',
        title: 'Deploy staging',
        status: 'blocked',
        createdAt: 1300
      }
    ])
    expect(digest.projectUpdates).toHaveLength(1)
    expect(digest.projectUpdates[0]).toMatchObject({
      workspaceId: workspace.id,
      name: 'Active Repo',
      branch: 'feat/work',
      dirtyFileCount: 1
    })
    expect(digest.projectUpdates[0].recentCommits[0]).toContain('feat: external commit')
    expect(digest.totalItems).toBe(4)
  })
})
