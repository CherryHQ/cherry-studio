import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { create } from 'tar'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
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
    expect(await service.cleanupStatus()).toMatchObject({ count: 1 })
    await service.releaseUsage(id)
    expect(broadcast).toHaveBeenCalledTimes(2)
    expect(await service.cleanupStatus()).toMatchObject({ count: 0 })
  })

  it.each(['count', 'bytes'])(
    'admits the exact journal %s limit and leaves the file intact on overflow',
    async (limit) => {
      const file = path.join(root, 'workspace-usage.json')
      const input = { sessionId: 'session', cwd: root, owner: { kind: 'runtime' as const, contextId: 'context' } }
      const record = () => ({ id: randomUUID(), ...input, createdAt: Date.now() })
      const seed = Array.from({ length: limit === 'count' ? 4095 : 1 }, record)
      if (limit === 'bytes') {
        const remaining = 16 * 1024 * 1024 - Buffer.byteLength(JSON.stringify([...seed, record()]))
        seed[0].cwd += 'x'.repeat(remaining)
      }
      await writeFile(file, JSON.stringify(seed))
      const id = await service.acquireUsage(input)
      const full = await readFile(file, 'utf8')
      if (limit === 'bytes') expect(Buffer.byteLength(full)).toBe(16 * 1024 * 1024)
      else expect(JSON.parse(full)).toHaveLength(4096)
      await expect(service.acquireUsage(input)).rejects.toThrow(/capacity/)
      expect(await readFile(file, 'utf8')).toBe(full)
      await service.releaseUsage(id)
      expect(await readFile(file, 'utf8')).toBe(JSON.stringify(seed))
    }
  )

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

  it('defers reclaim for a resource launched elsewhere, then reclaims only after cleanup', async () => {
    const id = await service.acquireUsage({
      sessionId: 'session',
      cwd: root,
      owner: { kind: 'runtime', contextId: 'retained-in-user-workspace' }
    })
    const sweep = () => service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    expect(await sweep()).toEqual([])
    expect(await output()).toBe('recoverable output')
    await service.releaseUsage(id)
    expect(await sweep()).toContain(workspace.path)
    expect(existsSync(workspace.path)).toBe(false)
  })

  it('keeps orphan protection after restart and refuses release without the original cleanup owner', async () => {
    const id = await service.acquireUsage({
      sessionId: workspace.id,
      cwd: workspace.path,
      owner: { kind: 'terminal', resourceId: crypto.randomUUID(), generation: crypto.randomUUID() }
    })
    await service.acquireUsage({
      sessionId: workspace.id,
      cwd: workspace.path,
      owner: { kind: 'preparation', operationId: 'prepare' }
    })
    BaseService.resetInstances()
    const restarted = new AgentWorkspaceStorageService()
    const recovered = await restarted.listUnconfirmedUsage(workspace.id)
    expect(recovered).toMatchObject([{ id, cwd: workspace.path }])
    await restarted.releaseUsage(id)
    expect(
      await restarted.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    ).toEqual([])
    expect(await output()).toBe('recoverable output')
  })

  it('disables admission and reclaim when recovery records are unreadable', async () => {
    await writeFile(path.join(root, 'workspace-usage.json'), '{truncated')
    await expect(
      service.acquireUsage({ sessionId: workspace.id, cwd: root, owner: { kind: 'runtime', contextId: 'new' } })
    ).rejects.toThrow('recovery requires verification')
    expect(
      await service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    ).toEqual([])
    expect(await output()).toBe('recoverable output')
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
      { sessionId: workspace.id, cwd: root, owner: { kind: 'runtime', contextId: 'recovery' } },
      { waitForReclaim: true }
    )
    try {
      await expect(
        service.acquireUsage({ sessionId: workspace.id, cwd: root, owner: { kind: 'runtime', contextId: 'new' } })
      ).rejects.toThrow('reclaim is in progress')
    } finally {
      finish.resolve()
    }
    await sweep
    deletion.mockRestore()
    await service.releaseUsage(await recovery)
    expect(existsSync(workspace.path)).toBe(false)
  })

  it('does not grant a queued acquisition after a failed release rolls back', async () => {
    const input = { sessionId: workspace.id, cwd: root, owner: { kind: 'runtime' as const, contextId: 'first' } }
    const id = await service.acquireUsage(input)
    const entered = Promise.withResolvers<void>()
    const sync = Promise.withResolvers<void>()
    vi.spyOn(storage, 'syncWorkspaceStorageDirectory').mockImplementationOnce(() => {
      entered.resolve()
      return sync.promise
    })
    const release = service.releaseUsage(id)
    await entered.promise
    const next = service.acquireUsage(input)
    sync.reject(new Error('disk full'))
    await expect(release).rejects.toThrow('disk full')
    await expect(next).rejects.toThrow('verification')
    expect(await service.retryUsageJournal(id)).toBe(true)
  })

  it('retries only the journal after confirmed cleanup and allows admission again', async () => {
    const input = { sessionId: workspace.id, cwd: root, owner: { kind: 'runtime' as const, contextId: 'released' } }
    const id = await service.acquireUsage(input)
    vi.spyOn(storage, 'syncWorkspaceStorageDirectory').mockRejectedValueOnce(new Error('disk full'))
    await expect(service.releaseUsage(id)).rejects.toThrow('disk full')
    await expect(service.acquireUsage(input)).rejects.toThrow('verification')
    expect(await service.retryUsageJournal(id)).toBe(true)
    expect(await service.listUnconfirmedUsage()).toEqual([])
    const live = await service.acquireUsage(input)
    expect(await service.retryUsageJournal(live)).toBe(false)
    await service.releaseUsage(live)
  })

  it('retains exclusion when persistence cannot confirm directory durability', async () => {
    vi.spyOn(storage, 'syncWorkspaceStorageDirectory').mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(
      service.acquireUsage({ sessionId: workspace.id, cwd: root, owner: { kind: 'runtime', contextId: 'new' } })
    ).rejects.toThrow('storage unavailable')
    expect(
      await service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    ).toEqual([])
    expect(await output()).toBe('recoverable output')
  })

  it('can retry a failed checkpoint only when admission never granted storage access', async () => {
    vi.spyOn(storage, 'syncWorkspaceStorageDirectory').mockRejectedValueOnce(new Error('disk full'))
    await expect(
      service.acquireUsage({ sessionId: workspace.id, cwd: root, owner: { kind: 'runtime', contextId: 'rejected' } })
    ).rejects.toThrow('disk full')
    const [record] = await service.listUnconfirmedUsage(workspace.id)
    expect(await service.cleanupStatus()).toEqual({ count: 1, recoveryFailed: true })
    expect(await service.retryUsageJournal(record.id)).toBe(true)
    expect(await service.cleanupStatus()).toEqual({ count: 0, recoveryFailed: false })
    const admitted = await service.acquireUsage({
      sessionId: workspace.id,
      cwd: root,
      owner: { kind: 'runtime', contextId: 'retry' }
    })
    await service.releaseUsage(admitted)
    expect(
      await service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    ).toContain(workspace.path)
  })

  it('keeps repeated cleanup waits pending until the same durable release completes', async () => {
    const id = await service.acquireUsage({
      sessionId: workspace.id,
      cwd: root,
      owner: { kind: 'runtime', contextId: 'live' }
    })
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const sync = storage.syncWorkspaceStorageDirectory
    vi.spyOn(storage, 'syncWorkspaceStorageDirectory').mockImplementationOnce(async (directory) => {
      entered.resolve()
      await finish.promise
      await sync(directory)
    })
    const first = service.releaseUsage(id)
    await entered.promise
    let settled = false
    const second = service.releaseUsage(id).then(() => {
      settled = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    finish.resolve()
    await Promise.all([first, second])
    expect(
      await service.reclaimOrphanWorkspace(workspace.path, { now: Date.now() + 60_000, freshnessGateMs: 0 })
    ).toContain(workspace.path)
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
})
