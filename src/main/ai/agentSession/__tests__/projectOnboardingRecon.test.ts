import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { personalAssistantHandlers } from '@data/api/handlers/personalAssistant'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { ErrorCode } from '@shared/data/api/errors'

import { inspectDirectoryOnboarding, inspectProjectOnboarding } from '../projectOnboardingRecon'

const execFileAsync = promisify(execFile)

async function runGit(cwd: string, args: readonly string[]) {
  await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })
}

describe('projectOnboardingRecon', () => {
  const dbh = setupTestDatabase()
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'pa-recon-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('collects Git state, stack, AGENTS.md, README summary, and unchecked TODOs from a Git repository', async () => {
    await runGit(root, ['init', '-b', 'main'])
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        dependencies: { react: '^19.0.0', electron: '^35.0.0' },
        devDependencies: { typescript: '^5.7.0', vite: '^6.0.0' }
      })
    )
    await writeFile(
      path.join(root, 'README.md'),
      [
        '# Demo App',
        '',
        '![build](https://example.com/badge.svg)',
        '',
        'A desktop workspace assistant built for deterministic onboarding recon.',
        'It summarizes project status quickly.',
        '',
        '## Usage',
        'Run pnpm dev.'
      ].join('\n')
    )
    await writeFile(path.join(root, 'AGENTS.md'), '# Agent instructions\nFollow tests.\n')
    await writeFile(
      path.join(root, 'TODO.md'),
      [
        '# Tasks',
        '- [x] Completed task',
        '- [ ] Wire project recon endpoint',
        '- [ ] Add catch-up digest card',
        '* [ ] Document shared KB access',
        '- [ ] Item four',
        '- [ ] Item five',
        '- [ ] Item six should be truncated'
      ].join('\n')
    )

    await runGit(root, ['add', '.'])
    await runGit(root, ['commit', '-m', 'chore: initial project files'])
    // Add an untracked dirty file after committing.
    await writeFile(path.join(root, 'draft.txt'), 'uncommitted change\n')

    const workspace = agentWorkspaceService.findOrCreateByPath(root, { name: 'Demo App' })
    const recon = await inspectProjectOnboarding(workspace.id)

    expect(recon.workspaceId).toBe(workspace.id)
    expect(recon.name).toBe('Demo App')
    expect(recon.isGitRepo).toBe(true)
    expect(recon.branch).toBe('main')
    expect(recon.dirtyFileCount).toBe(1)
    expect(recon.recentCommits).toHaveLength(1)
    expect(recon.recentCommits[0]).toContain('chore: initial project files')
    expect(recon.stack).toEqual(expect.arrayContaining(['Node.js', 'TypeScript', 'React', 'Electron', 'Vite']))
    expect(recon.hasAgentInstructions).toBe(true)
    expect(recon.readmeSummary).toBe(
      'A desktop workspace assistant built for deterministic onboarding recon. It summarizes project status quickly.'
    )
    expect(recon.openTodos).toEqual([
      'Wire project recon endpoint',
      'Add catch-up digest card',
      'Document shared KB access',
      'Item four',
      'Item five'
    ])

    // Verify DataApi handler wiring returns the same structured recon.
    const handlerRecon = await personalAssistantHandlers['/pa/projects/:workspaceId/recon'].GET({
      params: { workspaceId: workspace.id }
    })
    expect(handlerRecon).toEqual(recon)
    expect(dbh.db).toBeDefined()
  })

  it('handles non-Git directories and truncates oversized README summaries safely', async () => {
    await writeFile(path.join(root, 'pyproject.toml'), '[project]\nname = "scout"\n')
    await writeFile(path.join(root, 'README.md'), `# Scout\n\n${'word '.repeat(80)}\n`)

    const recon = await inspectDirectoryOnboarding('ws-non-git', 'Scout', root)

    expect(recon.isGitRepo).toBe(false)
    expect(recon.branch).toBeUndefined()
    expect(recon.dirtyFileCount).toBe(0)
    expect(recon.recentCommits).toEqual([])
    expect(recon.stack).toEqual(['Python'])
    expect(recon.hasAgentInstructions).toBe(false)
    expect(recon.readmeSummary).toBeDefined()
    expect(recon.readmeSummary!.length).toBeLessThanOrEqual(240)
    expect(recon.openTodos).toEqual([])
  })

  it('returns safe empty recon for a missing directory path and throws NOT_FOUND for unknown workspace IDs', async () => {
    const missingPath = path.join(root, 'does-not-exist')
    const recon = await inspectDirectoryOnboarding('ws-missing', 'Missing', missingPath)

    expect(recon).toEqual({
      workspaceId: 'ws-missing',
      name: 'Missing',
      isGitRepo: false,
      dirtyFileCount: 0,
      recentCommits: [],
      stack: [],
      hasAgentInstructions: false,
      openTodos: []
    })

    await expect(inspectProjectOnboarding('non-existent-workspace')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
  })
})
