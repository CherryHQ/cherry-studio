import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { create } from 'tar'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { AgentSessionWorkspaceError } from '@main/ai/runtime/agentSessionWorkspace'
import { BaseService } from '@main/core/lifecycle/BaseService'

import * as storage from '../agentWorkspaceStorage'
import { AgentWorkspaceStorageService } from '../AgentWorkspaceStorageService'

const quiesce = async () => {}
let service: AgentWorkspaceStorageService

describe(`workspace storage protocol (${process.platform})`, () => {
  setupTestDatabase()
  let root: string
  let workspace: { id: string; path: string }
  const archive = () => service.archiveWorkspace(workspace, quiesce)
  const restore = (activate: () => void = () => {}) => service.restoreWorkspaces([workspace], activate, quiesce)
  const reconcile = (state: 'active' | 'archived' = 'archived') => service.reconcileWorkspace(workspace, state, quiesce)
  const record = () => readFile(`${workspace.path}.storage.json`, 'utf8').then(JSON.parse)
  const output = (suffix = '') => readFile(path.join(`${workspace.path}${suffix}`, 'result.txt'), 'utf8')

  it('invalidates cleanup status on loss and confirmed release only once per transition', async () => {
    const id = await service.acquireUsage({
      sessionId: workspace.id,
      cwd: root,
      owner: { kind: 'terminal', resourceId: crypto.randomUUID(), generation: crypto.randomUUID() }
    })
    const broadcast = vi.mocked(application.get('IpcApiService').broadcast)
    broadcast.mockClear()
    service.markUsageUnconfirmed(id)
    service.markUsageUnconfirmed(id)
    expect(broadcast).toHaveBeenCalledExactlyOnceWith('agent.workspace.cleanup_changed', undefined)
    expect(service.cleanupStatus()).toMatchObject({ count: 1 })
    service.releaseUsage(id)
    expect(broadcast).toHaveBeenCalledTimes(2)
    expect(service.cleanupStatus()).toMatchObject({ count: 0 })
  })

  it('keeps the reservation during shutdown and rechecks eligibility before packing', async () => {
    let archived = true
    const result = await service.archiveWorkspace(
      workspace,
      async () => {
        expect(await service.purgeWorkspace(workspace, quiesce)).toBe(false)
        archived = false
      },
      () => archived
    )
    expect(result).toBe('skipped')
    expect(await output()).toBe('recoverable output')
  })

  const sweep = () => service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
  const hold = (cwd: string) =>
    service.acquireUsage({ sessionId: workspace.id, cwd, owner: { kind: 'runtime', contextId: 'test' } })

  it('reclaims an unrelated sibling even with an unconfirmed owner and a stale journal', async () => {
    await writeFile(path.join(root, 'workspace-usage.json'), '{truncated')
    const id = await hold(workspace.path + '-other')
    service.markUsageUnconfirmed(id)
    expect(await sweep()).toContain(workspace.path)
    expect(service.listUnconfirmedUsage()).toMatchObject([{ id }])
  })

  it('protects independent owners through a directory alias until the last cleanup', async () => {
    const alias = path.join(root, 'alias')
    await symlink(workspace.path, alias, 'junction')
    const first = await hold(workspace.path)
    const second = await hold(path.join(alias, 'empty'))
    service.markUsageUnconfirmed(second)
    service.releaseUsage(first)
    service.releaseUsage(first)
    expect(await sweep()).toEqual([])
    expect(await output()).toBe('recoverable output')
    service.releaseUsage(second)
    expect(await sweep()).toContain(workspace.path)
    expect(existsSync(path.join(root, 'workspace-usage.json'))).toBe(false)
  })

  it('keeps both launch and observed shell directories protected, including during the process check', async () => {
    const id = await hold(root)
    const probe = async () => {
      service.observeUsageCwd(id, workspace.path)
      return []
    }
    expect(
      await service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60000, freshnessGateMs: 0 }, probe)
    ).toEqual([])
    expect(await output()).toBe('recoverable output')
    service.releaseUsage(id)
    await expect(
      service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60000, freshnessGateMs: 0 }, async () => {
        throw new Error('probe failed')
      })
    ).rejects.toThrow('probe failed')
    expect(await output()).toBe('recoverable output')
    expect(await sweep()).toContain(workspace.path)
  })

  it('refuses new storage use while destructive reclaim is underway', async () => {
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const remove = storage.removeWorkspaceArtifact
    const deletion = vi.spyOn(storage, 'removeWorkspaceArtifact').mockImplementation(async (...args) => {
      entered.resolve()
      await finish.promise
      return remove(...args)
    })
    const sweep = service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    await entered.promise
    const recovery = service.acquireUsage(
      { sessionId: workspace.id, cwd: workspace.path, owner: { kind: 'runtime', contextId: 'recovery' } },
      { waitForReclaim: true }
    )
    try {
      service.releaseUsage(await hold(workspace.path + '-other'))
      await expect(
        service.acquireUsage({
          sessionId: workspace.id,
          cwd: workspace.path,
          owner: { kind: 'runtime', contextId: 'new' }
        })
      ).rejects.toThrow('reclaim is in progress')
    } finally {
      finish.resolve()
    }
    await sweep
    deletion.mockRestore()
    service.releaseUsage(await recovery)
    expect(existsSync(workspace.path)).toBe(false)
  })

  beforeEach(async () => {
    BaseService.resetInstances()
    service = new AgentWorkspaceStorageService()
    MockApplicationUtils.setService('AgentWorkspaceStorageService', service)
    root = await mkdtemp(path.join(os.tmpdir(), 'workspace-protocol-'))
    workspace = { id: 'session', path: path.join(root, '2026-10-14', 'session') }
    vi.spyOn(application, 'getPath').mockImplementation((_key, file) => (file ? path.join(root, file) : root))
    await mkdir(path.join(workspace.path, 'empty'), { recursive: true })
    await writeFile(path.join(workspace.path, 'result.txt'), 'recoverable output')
    await writeFile(path.join(workspace.path, '.hidden'), Buffer.from([0, 1, 255]))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('round trips output, binary and hidden files, and empty directories', async () => {
    await archive()
    expect(existsSync(workspace.path)).toBe(false)
    await restore()
    expect(await output()).toBe('recoverable output')
    expect(await readFile(path.join(workspace.path, '.hidden'))).toEqual(Buffer.from([0, 1, 255]))
    expect(existsSync(path.join(workspace.path, 'empty'))).toBe(true)
    expect(existsSync(`${workspace.path}.tar.gz`)).toBe(false)
    expect(existsSync(`${workspace.path}.storage.json`)).toBe(false)
    await archive()
    await archive()
    await restore()
    expect(await output()).toBe('recoverable output')
  })

  it.each(['staging', 'packing', 'publishing'] as const)('resumes archive after durable %s intent', async (phase) => {
    const write = storage.writeWorkspaceStorageRecord
    vi.spyOn(storage, 'writeWorkspaceStorageRecord').mockImplementation(async (target, entry) => {
      await write(target, entry)
      if (entry.operation === 'archive' && entry.phase === phase) throw new Error('interrupted')
    })
    await expect(archive()).rejects.toThrow('interrupted')
    expect((await record()).operation).toBe('archive')
    vi.restoreAllMocks()
    vi.spyOn(application, 'getPath').mockImplementation((_key, file) => (file ? path.join(root, file) : root))
    await reconcile()
    expect(existsSync(workspace.path)).toBe(false)
    await restore()
    expect(await output()).toBe('recoverable output')
  })

  it.each(['preparing', 'prepared', 'published'] as const)(
    'sweep continues restore after %s without activating or recompressing',
    async (phase) => {
      await archive()
      const backup = await readFile(`${workspace.path}.tar.gz`)
      const write = storage.writeWorkspaceStorageRecord
      const failure = vi.spyOn(storage, 'writeWorkspaceStorageRecord').mockImplementation(async (target, entry) => {
        await write(target, entry)
        if (entry.operation === 'restore' && entry.phase === phase) throw new Error('interrupted')
      })
      let activated = false
      await expect(
        restore(() => {
          activated = true
        })
      ).rejects.toThrow('interrupted')
      failure.mockRestore()
      await reconcile()
      await reconcile()
      expect(activated).toBe(false)
      expect((await record()).operation).toBe('restore')
      expect((await record()).phase).toBe('published')
      expect(await readFile(`${workspace.path}.tar.gz`)).toEqual(backup)
      expect(await output()).toBe('recoverable output')
      await restore(() => {
        activated = true
      })
      expect(activated).toBe(true)
      expect(existsSync(`${workspace.path}.tar.gz`)).toBe(false)
    }
  )

  it.each(['archive', 'restore'] as const)(
    'recognizes a %s rename completed before its phase was recorded',
    async (operation) => {
      if (operation === 'restore') await archive()
      const move = storage.moveWorkspacePath
      const failure = vi.spyOn(storage, 'moveWorkspacePath').mockImplementation(async (managedRoot, from, to) => {
        await move(managedRoot, from, to)
        if (to === (operation === 'archive' ? `${workspace.path}.archiving` : workspace.path))
          throw new Error('rename interrupted')
      })
      await expect(operation === 'archive' ? archive() : restore()).rejects.toThrow('rename interrupted')
      failure.mockRestore()
      await reconcile()
      await restore()
      expect(await output()).toBe('recoverable output')
    }
  )

  it('retains the verified archive and intent when source cleanup is interrupted', async () => {
    const remove = storage.removeWorkspaceArtifact
    const failure = vi
      .spyOn(storage, 'removeWorkspaceArtifact')
      .mockImplementation(async (managedRoot, target, identity) => {
        if (target === `${workspace.path}.archiving`) {
          await rm(path.join(target, '.hidden'))
          throw new Error('cleanup interrupted')
        }
        return remove(managedRoot, target, identity)
      })
    await expect(archive()).rejects.toThrow('cleanup interrupted')
    expect((await record()).phase).toBe('publishing')
    failure.mockRestore()
    await restore()
    expect(await readFile(path.join(workspace.path, '.hidden'))).toEqual(Buffer.from([0, 1, 255]))
    expect(await output()).toBe('recoverable output')
  })

  it('keeps the complete pending source when compression fails and can restore it', async () => {
    vi.spyOn(storage, 'packWorkspaceDirectory').mockRejectedValueOnce(new Error('disk full'))
    await expect(archive()).rejects.toThrow('disk full')
    expect(await output('.archiving')).toBe('recoverable output')
    await restore()
    expect(await output()).toBe('recoverable output')
  })

  it.each(['preparing', 'prepared'] as const)(
    'sweep preserves an interrupted pending-source restore at %s',
    async (phase) => {
      vi.spyOn(storage, 'packWorkspaceDirectory').mockRejectedValueOnce(new Error('disk full'))
      await expect(archive()).rejects.toThrow()
      const write = storage.writeWorkspaceStorageRecord
      const failure = vi.spyOn(storage, 'writeWorkspaceStorageRecord').mockImplementation(async (target, entry) => {
        await write(target, entry)
        if (entry.operation === 'restore' && entry.phase === phase) throw new Error('interrupted')
      })
      await expect(restore()).rejects.toThrow('interrupted')
      failure.mockRestore()
      await reconcile()
      await reconcile()
      expect((await record()).operation).toBe('restore')
      expect(await output()).toBe('recoverable output')
      expect(existsSync(`${workspace.path}.tar.gz`)).toBe(false)
      await restore()
      expect(await output()).toBe('recoverable output')
    }
  )

  it('keeps the backup until activation succeeds and accepts a retry after DB failure', async () => {
    await archive()
    const backup = await readFile(`${workspace.path}.tar.gz`)
    await expect(
      restore(() => {
        throw new Error('DB failure')
      })
    ).rejects.toThrow('DB failure')
    await reconcile()
    expect(await readFile(`${workspace.path}.tar.gz`)).toEqual(backup)
    expect((await record()).phase).toBe('published')
    await restore()
    expect(existsSync(`${workspace.path}.tar.gz`)).toBe(false)
  })

  it('resumes a pending source moved into staging before publication', async () => {
    vi.spyOn(storage, 'packWorkspaceDirectory').mockRejectedValueOnce(new Error('disk full'))
    await expect(archive()).rejects.toThrow()
    const move = storage.moveWorkspacePath
    const interruption = vi.spyOn(storage, 'moveWorkspacePath').mockImplementation(async (managedRoot, from, to) => {
      await move(managedRoot, from, to)
      if (from === `${workspace.path}.archiving`) throw new Error('interrupted after staging')
    })
    await expect(restore()).rejects.toThrow('interrupted after staging')
    interruption.mockRestore()
    await reconcile()
    await restore()
    expect(await output()).toBe('recoverable output')
    expect(existsSync(`${workspace.path}.storage.json`)).toBe(false)
  })

  it.each(['committed', 'backup-removed'] as const)('finishes cleanup after %s and DB activation', async (phase) => {
    await archive()
    if (phase === 'committed')
      vi.spyOn(storage, 'removeWorkspaceArtifact').mockRejectedValueOnce(new Error('cleanup failed'))
    else vi.spyOn(storage, 'clearWorkspaceStorageRecord').mockRejectedValueOnce(new Error('cleanup failed'))
    let activated = false
    await restore(() => {
      activated = true
    })
    expect(activated).toBe(true)
    expect((await record()).phase).toBe('committed')
    await reconcile('active')
    expect(existsSync(`${workspace.path}.storage.json`)).toBe(false)
    expect(existsSync(`${workspace.path}.tar.gz`)).toBe(false)
    expect(await output()).toBe('recoverable output')
  })

  it('archives changes made after a published restore using the live directory', async () => {
    await archive()
    await expect(
      restore(() => {
        throw new Error('DB failure')
      })
    ).rejects.toThrow()
    await writeFile(path.join(workspace.path, 'result.txt'), 'newer output')
    await archive()
    await restore()
    expect(await output()).toBe('newer output')
  })

  it.each(['directory', 'archive', 'record'] as const)(
    'refuses recovery when its %s evidence was replaced',
    async (kind) => {
      await archive()
      const backup = await readFile(`${workspace.path}.tar.gz`)
      await expect(
        restore(() => {
          throw new Error('DB failure')
        })
      ).rejects.toThrow()
      if (kind === 'directory') {
        await rename(workspace.path, `${workspace.path}.kept`)
        await mkdir(workspace.path)
        await writeFile(path.join(workspace.path, 'keep.txt'), 'unrelated')
      } else if (kind === 'archive') await writeFile(`${workspace.path}.tar.gz`, 'replacement')
      else await writeFile(`${workspace.path}.storage.json`, '{broken')
      await expect(restore()).rejects.toThrow()
      await expect(reconcile('active')).rejects.toThrow()
      if (kind !== 'archive') expect(await readFile(`${workspace.path}.tar.gz`)).toEqual(backup)
      else expect(await readFile(`${workspace.path}.tar.gz`, 'utf8')).toBe('replacement')
    }
  )

  it('rejects corrupt archives and traversal entries before publishing', async () => {
    await archive()
    await writeFile(`${workspace.path}.tar.gz`, 'corrupt')
    await expect(restore()).rejects.toThrow()
    expect(existsSync(workspace.path)).toBe(false)
    await service.purgeWorkspace(workspace, quiesce)
    await mkdir(workspace.path)
    await writeFile(path.join(workspace.path, 'result.txt'), 'safe')
    await create({ cwd: workspace.path, file: `${workspace.path}.tar.gz`, gzip: true, prefix: '../escape' }, [
      'result.txt'
    ])
    await rm(workspace.path, { recursive: true })
    await expect(restore()).rejects.toThrow('Unsafe workspace archive entry')
    expect(existsSync(path.join(root, '2026-10-14', 'escape'))).toBe(false)
  })

  it('preserves external link targets and retains a recoverable source', async () => {
    const linked = path.join(root, 'linked')
    await mkdir(linked)
    await writeFile(path.join(linked, 'keep.txt'), 'external')
    await symlink(linked, path.join(workspace.path, 'link'), 'junction')
    await expect(archive()).rejects.toThrow()
    expect(await output('.archiving')).toBe('recoverable output')
    expect(await readFile(path.join(linked, 'keep.txt'), 'utf8')).toBe('external')
  })

  it('leaves an unmaterialized workspace unmaterialized', async () => {
    await rm(workspace.path, { recursive: true })
    let activated = false
    await restore(() => {
      activated = true
    })
    expect(activated).toBe(true)
    expect(existsSync(workspace.path)).toBe(false)
    expect(existsSync(`${workspace.path}.storage.json`)).toBe(false)
  })

  it('retains purge intent when storage deletion fails and sweeps it as a group', async () => {
    await archive()
    await writeFile(path.join(root, 'keep.txt'), 'keep')
    const remove = vi.spyOn(storage, 'removeWorkspaceArtifact').mockRejectedValueOnce(new Error('storage busy'))
    await expect(service.purgeWorkspace(workspace, quiesce)).rejects.toThrow('storage busy')
    remove.mockRestore()
    expect((await record()).operation).toBe('purge')
    expect(existsSync(`${workspace.path}.tar.gz`)).toBe(true)
    await service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    expect(service.workspaceStoragePaths(workspace.path).some(existsSync)).toBe(false)
    expect(await readFile(path.join(root, 'keep.txt'), 'utf8')).toBe('keep')
  })

  it('freshness of any orphan artifact protects its operation and every copy', async () => {
    await archive()
    await mkdir(`${workspace.path}.restoring`)
    const backup = await readFile(`${workspace.path}.tar.gz`)
    expect(await service.reclaimOrphanWorkspace(workspace.path, { now: Date.now(), freshnessGateMs: 300_000 })).toEqual(
      []
    )
    expect(await readFile(`${workspace.path}.tar.gz`)).toEqual(backup)
    expect(existsSync(`${workspace.path}.restoring`)).toBe(true)
  })

  it('retains deletion intent through partial removal and retries the remaining artifacts', async () => {
    await archive()
    const remove = storage.removeWorkspaceArtifact
    const interruption = vi
      .spyOn(storage, 'removeWorkspaceArtifact')
      .mockImplementation(async (managedRoot, target, identity) => {
        await remove(managedRoot, target, identity)
        if (target === `${workspace.path}.tar.gz`) throw new Error('interrupted deletion')
      })
    await expect(service.purgeWorkspace(workspace, quiesce)).rejects.toThrow('interrupted deletion')
    expect((await record()).operation).toBe('purge')
    interruption.mockRestore()
    await service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    expect(service.workspaceStoragePaths(workspace.path).some(existsSync)).toBe(false)
  })

  it('refuses root and outside paths', async () => {
    await expect(service.archiveWorkspace({ id: 'root', path: root }, quiesce)).rejects.toThrow()
    await expect(service.archiveWorkspace({ id: 'outside', path: path.dirname(root) }, quiesce)).rejects.toThrow()
    expect(await output()).toBe('recoverable output')
  })

  describe('ensureActiveSystemWorkspace', () => {
    it('creates a missing system workspace even before the managed root exists and is idempotent', async () => {
      const missingRoot = path.join(root, 'uninitialized-system-root')
      const target = path.join(missingRoot, '2026-12-29', 'session-new')
      vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
        key === 'feature.agents.system_workspaces' ? missingRoot : file ? path.join(root, file) : root
      )

      await service.ensureActiveSystemWorkspace({ id: 'session-new', path: target })
      expect(existsSync(target)).toBe(true)

      await writeFile(path.join(target, 'keep.txt'), 'ok')
      await service.ensureActiveSystemWorkspace({ id: 'session-new', path: target })
      expect(await readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('ok')
    })

    it('rejects paths outside the managed root or while relocation is blocked without creating them', async () => {
      const outside = path.join(path.dirname(root), `outside-${Date.now()}`)
      await expect(service.ensureActiveSystemWorkspace({ id: 'outside', path: outside })).rejects.toThrow()
      expect(existsSync(outside)).toBe(false)

      const blocked = path.join(root, '2026-12-29', 'blocked-session')
      service.blockRelocation(blocked)
      await expect(service.ensureActiveSystemWorkspace({ id: 'blocked', path: blocked })).rejects.toThrow()
      expect(existsSync(blocked)).toBe(false)
    })

    it('refuses to create an empty directory over an archived workspace and keeps restore working', async () => {
      await archive()
      expect(existsSync(workspace.path)).toBe(false)
      expect(existsSync(`${workspace.path}.tar.gz`)).toBe(true)

      await expect(service.ensureActiveSystemWorkspace(workspace)).rejects.toThrow()
      expect(existsSync(workspace.path)).toBe(false)

      await restore()
      expect(await output()).toBe('recoverable output')
    })

    it('refuses to create an empty directory when a pending .archiving directory or .storage.json exists', async () => {
      const pendingDir = `${workspace.path}.archiving`
      await rename(workspace.path, pendingDir)

      await expect(service.ensureActiveSystemWorkspace(workspace)).rejects.toThrow()
      expect(existsSync(workspace.path)).toBe(false)

      await rm(pendingDir, { recursive: true, force: true })
      await writeFile(`${workspace.path}.storage.json`, JSON.stringify({}))
      await expect(service.ensureActiveSystemWorkspace(workspace)).rejects.toThrow()
      expect(existsSync(workspace.path)).toBe(false)
    })

    it('rejects when another storage reservation holds the path with retryable=true', async () => {
      await rm(workspace.path, { recursive: true, force: true })
      const release = service.reserveWorkspaceStorage(service.workspaceStoragePaths(workspace.path), workspace.path)
      expect(typeof release).toBe('function')
      try {
        await expect(service.ensureActiveSystemWorkspace(workspace)).rejects.toMatchObject({ retryable: true })
        expect(existsSync(workspace.path)).toBe(false)
      } finally {
        if (typeof release === 'function') release()
      }
    })

    it('rejects symlinked paths inside the managed system workspaces root', async () => {
      const outsideTarget = await mkdtemp(path.join(os.tmpdir(), 'workspace-outside-'))
      try {
        const symlinkParent = path.join(root, 'linked-date')
        await symlink(outsideTarget, symlinkParent, 'junction')
        const target = path.join(symlinkParent, 'session-uuid')

        await expect(service.ensureActiveSystemWorkspace({ id: 'linked', path: target })).rejects.toThrow(
          AgentSessionWorkspaceError
        )
        expect(existsSync(target)).toBe(false)
      } finally {
        await rm(outsideTarget, { recursive: true, force: true })
      }
    })

    // oxlint-disable-next-line native-platform/explicit-tags -- The fixture uses POSIX directory permissions.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'rejects with AgentSessionWorkspaceError when the parent directory is read-only',
      async () => {
        const readOnlyParent = path.join(root, '2026-12-29')
        await mkdir(readOnlyParent, { recursive: true })
        await chmod(readOnlyParent, 0o555)
        const target = path.join(readOnlyParent, 'readonly-session')
        try {
          await expect(service.ensureActiveSystemWorkspace({ id: 'readonly-session', path: target })).rejects.toThrow(
            AgentSessionWorkspaceError
          )
          expect(existsSync(target)).toBe(false)
        } finally {
          await chmod(readOnlyParent, 0o755)
        }
      }
    )

    it('succeeds when a descendant subdirectory is registered as a user workspace while keeping archive and purge blocked', async () => {
      const nested = path.join(workspace.path, 'project')
      await mkdir(nested, { recursive: true })
      await writeFile(path.join(nested, 'keep.txt'), 'user work')
      agentWorkspaceService.findOrCreateByPath(nested)

      await expect(service.ensureActiveSystemWorkspace(workspace)).resolves.toBeUndefined()
      expect(await readFile(path.join(nested, 'keep.txt'), 'utf8')).toBe('user work')
      expect(await service.archiveWorkspace(workspace, quiesce)).toBe('blocked')
      expect(await service.purgeWorkspace(workspace, quiesce)).toBe(false)
      expect(await readFile(path.join(nested, 'keep.txt'), 'utf8')).toBe('user work')
    })
  })

  describe('hasSystemWorkspaceUserContentsSync', () => {
    it('returns false for missing, empty, or OS-metadata-only directories', async () => {
      const missing = path.join(root, '2026-10-14', 'missing-session')
      expect(service.hasSystemWorkspaceUserContentsSync(missing)).toBe(false)

      const empty = path.join(root, '2026-10-14', 'empty-session')
      await mkdir(empty, { recursive: true })
      expect(service.hasSystemWorkspaceUserContentsSync(empty)).toBe(false)

      for (const metadata of ['.DS_Store', '.localized', 'Thumbs.db', 'desktop.ini']) {
        await writeFile(path.join(empty, metadata), '')
      }
      expect(service.hasSystemWorkspaceUserContentsSync(empty)).toBe(false)
    })

    it('returns true for normal files, hidden files, subdirectories, or storage sidecars', async () => {
      const dir = path.join(root, '2026-10-14', 'content-session')
      await mkdir(dir, { recursive: true })

      await writeFile(path.join(dir, 'important.pdf'), 'pdf')
      expect(service.hasSystemWorkspaceUserContentsSync(dir)).toBe(true)
      await rm(path.join(dir, 'important.pdf'))

      await writeFile(path.join(dir, '.env'), 'SECRET=1')
      expect(service.hasSystemWorkspaceUserContentsSync(dir)).toBe(true)
      await rm(path.join(dir, '.env'))

      await mkdir(path.join(dir, 'subdir'))
      expect(service.hasSystemWorkspaceUserContentsSync(dir)).toBe(true)
      await rm(path.join(dir, 'subdir'), { recursive: true })

      await mkdir(path.join(dir, '.localized'))
      await writeFile(path.join(dir, '.localized', 'important.pdf'), 'pdf')
      expect(service.hasSystemWorkspaceUserContentsSync(dir)).toBe(true)
      await rm(path.join(dir, '.localized'), { recursive: true })

      const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'workspace-meta-symlink-'))
      try {
        await symlink(outsideDir, path.join(dir, '.DS_Store'), 'junction')
        expect(service.hasSystemWorkspaceUserContentsSync(dir)).toBe(true)
        await rm(path.join(dir, '.DS_Store'), { recursive: true, force: true })
      } finally {
        await rm(outsideDir, { recursive: true, force: true })
      }

      const sidecarOnly = path.join(root, '2026-10-14', 'sidecar-only')
      await writeFile(`${sidecarOnly}.tar.gz`, 'archive')
      expect(service.hasSystemWorkspaceUserContentsSync(sidecarOnly)).toBe(true)
      await rm(`${sidecarOnly}.tar.gz`)

      await writeFile(`${sidecarOnly}.storage.json`, '{}')
      expect(service.hasSystemWorkspaceUserContentsSync(sidecarOnly)).toBe(true)
    })

    // oxlint-disable-next-line native-platform/explicit-tags -- The fixture uses POSIX directory permissions.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'fails closed when the directory cannot be read',
      async () => {
        const unreadable = path.join(root, '2026-10-14', 'unreadable')
        await mkdir(unreadable, { recursive: true })
        await chmod(unreadable, 0o000)
        try {
          expect(service.hasSystemWorkspaceUserContentsSync(unreadable)).toBe(true)
        } finally {
          await chmod(unreadable, 0o755)
        }
      }
    )
  })

  describe('isHealthyActiveSystemWorkspace', () => {
    it('returns true only for an unblocked real directory under the managed root without storage sidecars', async () => {
      expect(await service.isHealthyActiveSystemWorkspace(workspace.path)).toBe(true)

      service.blockRelocation(workspace.path)
      expect(await service.isHealthyActiveSystemWorkspace(workspace.path)).toBe(false)
      service.completeRelocation(workspace.path, workspace.path)

      const outside = path.join(path.dirname(root), `outside-health-${Date.now()}`)
      expect(await service.isHealthyActiveSystemWorkspace(outside)).toBe(false)

      await writeFile(`${workspace.path}.storage.json`, '{}')
      expect(await service.isHealthyActiveSystemWorkspace(workspace.path)).toBe(false)
      await rm(`${workspace.path}.storage.json`)

      await writeFile(`${workspace.path}.tar.gz`, 'archive')
      expect(await service.isHealthyActiveSystemWorkspace(workspace.path)).toBe(false)
      await rm(`${workspace.path}.tar.gz`)

      await rm(workspace.path, { recursive: true, force: true })
      expect(await service.isHealthyActiveSystemWorkspace(workspace.path)).toBe(false)
    })

    it('returns false when the workspace path traverses a symlink', async () => {
      const outside = await mkdtemp(path.join(os.tmpdir(), 'workspace-health-outside-'))
      try {
        await mkdir(path.join(outside, 'session'))
        const link = path.join(root, 'linked-health')
        await symlink(outside, link, 'junction')
        expect(await service.isHealthyActiveSystemWorkspace(path.join(link, 'session'))).toBe(false)

        const leafLink = path.join(root, '2026-10-14', 'linked-session')
        await mkdir(path.dirname(leafLink), { recursive: true })
        await symlink(outside, leafLink, 'junction')
        expect(await service.isHealthyActiveSystemWorkspace(leafLink)).toBe(false)
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    })
  })
})
