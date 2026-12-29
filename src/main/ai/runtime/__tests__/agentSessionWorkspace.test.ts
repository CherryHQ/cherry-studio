import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { application } from '@application'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import { AgentSessionWorkspaceError, ensureSessionSystemWorkspaceDirectory } from '../agentSessionWorkspace'

let root: string
let systemWorkspacesRoot: string
const readOnlyDirs: string[] = []
const isRelocationBlocked = vi.fn(() => false)

function makeSession(overrides: {
  id?: string
  workspaceType?: AgentSessionEntity['workspace']['type']
  workspacePath: string
  environment?: AgentSessionEntity['environment']
}): AgentSessionEntity {
  return {
    id: overrides.id ?? 'session-1',
    workspace: {
      id: 'ws-1',
      type: overrides.workspaceType ?? AGENT_WORKSPACE_TYPE.SYSTEM,
      path: overrides.workspacePath,
      name: 'Workspace',
      icon: null,
      createdAt: 0,
      updatedAt: 0
    },
    ...(overrides.environment ? { environment: overrides.environment } : {})
  } as unknown as AgentSessionEntity
}

describe('ensureSessionSystemWorkspaceDirectory', () => {
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'cs-session-workspace-'))
    systemWorkspacesRoot = path.join(root, 'system_workspaces')
    mkdirSync(systemWorkspacesRoot, { recursive: true })
    isRelocationBlocked.mockReset().mockReturnValue(false)
    ;(application.getPath as Mock).mockImplementation((key: string) => {
      if (key === 'feature.agents.system_workspaces') return systemWorkspacesRoot
      throw new Error(`Unexpected application.getPath(${key})`)
    })
    ;(application.get as Mock).mockImplementation((name: string) => {
      if (name === 'AgentWorkspaceStorageService') return { isRelocationBlocked }
      if (name === 'PreferenceService') return { get: () => 'en-US' }
      throw new Error(`Unexpected application.get(${name})`)
    })
  })

  afterEach(() => {
    while (readOnlyDirs.length > 0) {
      const dir = readOnlyDirs.pop()!
      try {
        chmodSync(dir, 0o755)
      } catch {
        // Ignore cleanup permission reset errors for removed dirs.
      }
    }
    rmSync(root, { recursive: true, force: true })
    vi.mocked(application.getPath as Mock).mockReset()
    vi.mocked(application.get as Mock).mockReset()
  })

  it('creates a missing system workspace directory and is idempotent on repeat calls', async () => {
    const target = path.join(systemWorkspacesRoot, '2026-12-29', 'session-uuid')
    const session = makeSession({ workspacePath: target })

    expect(existsSync(target)).toBe(false)
    await ensureSessionSystemWorkspaceDirectory(session)
    expect(existsSync(target)).toBe(true)

    const marker = path.join(target, 'keep.txt')
    writeFileSync(marker, 'ok')

    await ensureSessionSystemWorkspaceDirectory(session)
    expect(existsSync(marker)).toBe(true)
  })

  it('rejects paths escaping the managed system workspaces root without creating them', async () => {
    const outsideRelative = path.join(systemWorkspacesRoot, '..', 'outside-relative')
    const outsideExternal = path.join(root, 'outside-external')

    for (const badPath of [outsideRelative, systemWorkspacesRoot, outsideExternal]) {
      await expect(ensureSessionSystemWorkspaceDirectory(makeSession({ workspacePath: badPath }))).rejects.toThrow(
        AgentSessionWorkspaceError
      )
    }

    expect(existsSync(outsideRelative)).toBe(false)
    expect(existsSync(outsideExternal)).toBe(false)
  })

  it('rejects symlinked paths inside the managed system workspaces root', async () => {
    const outsideTarget = path.join(root, 'real-outside')
    mkdirSync(outsideTarget, { recursive: true })
    const symlinkParent = path.join(systemWorkspacesRoot, 'linked-date')
    symlinkSync(outsideTarget, symlinkParent)
    const target = path.join(symlinkParent, 'session-uuid')

    await expect(ensureSessionSystemWorkspaceDirectory(makeSession({ workspacePath: target }))).rejects.toThrow(
      AgentSessionWorkspaceError
    )
    expect(existsSync(target)).toBe(false)
  })

  it('rejects when workspace relocation is blocked without creating the directory', async () => {
    const target = path.join(systemWorkspacesRoot, '2026-12-29', 'blocked')
    isRelocationBlocked.mockReturnValue(true)

    await expect(ensureSessionSystemWorkspaceDirectory(makeSession({ workspacePath: target }))).rejects.toThrow(
      AgentSessionWorkspaceError
    )
    expect(existsSync(target)).toBe(false)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture uses POSIX directory permissions.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'rejects with AgentSessionWorkspaceError when the parent directory is read-only',
    async () => {
      const readOnlyParent = path.join(systemWorkspacesRoot, '2026-12-29')
      mkdirSync(readOnlyParent, { recursive: true })
      chmodSync(readOnlyParent, 0o555)
      readOnlyDirs.push(readOnlyParent)
      const target = path.join(readOnlyParent, 'readonly-session')

      await expect(ensureSessionSystemWorkspaceDirectory(makeSession({ workspacePath: target }))).rejects.toThrow(
        AgentSessionWorkspaceError
      )
      expect(existsSync(target)).toBe(false)
    }
  )

  it('never creates a missing user workspace directory', async () => {
    const userTarget = path.join(root, 'missing-user-project')
    const session = makeSession({ workspaceType: AGENT_WORKSPACE_TYPE.USER, workspacePath: userTarget })

    await expect(ensureSessionSystemWorkspaceDirectory(session)).resolves.toBeUndefined()
    expect(existsSync(userTarget)).toBe(false)
  })

  it('never creates a directory when the session uses an environment', async () => {
    const target = path.join(systemWorkspacesRoot, '2026-12-29', 'env-session')
    const session = makeSession({
      workspaceType: AGENT_WORKSPACE_TYPE.SYSTEM,
      workspacePath: target,
      environment: {
        id: 'env-1',
        name: 'worktree',
        path: path.join(root, 'env-worktree')
      } as AgentSessionEntity['environment']
    })

    await expect(ensureSessionSystemWorkspaceDirectory(session)).resolves.toBeUndefined()
    expect(existsSync(target)).toBe(false)
  })
})
