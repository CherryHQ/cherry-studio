import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { CallContext } from '@cherrystudio/plugin-sdk/server'

import { DEFAULT_VCS_SETTINGS } from '../settings'
import { createWorkspaceStorageProvider } from '../workspaceStorageProvider'

function createCallContext(): CallContext {
  return { signal: new AbortController().signal } as CallContext
}

describe('createWorkspaceStorageProvider', () => {
  let rootDir: string
  let defaultWorktreesRoot: string
  let outsideDir: string
  let logger: { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> }

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-vcs-storage-'))
    defaultWorktreesRoot = path.join(rootDir, 'worktrees')
    outsideDir = path.join(rootDir, 'outside')
    logger = { warn: vi.fn(), info: vi.fn() }
    await Promise.all([fs.mkdir(defaultWorktreesRoot, { recursive: true }), fs.mkdir(outsideDir, { recursive: true })])
  })

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true })
  })

  it('scans orphans only inside defaultWorktreesRoot while returning custom activeEnvironmentsRoot from getRoots', async () => {
    const customRoot = path.join(outsideDir, 'custom-worktrees')
    await fs.mkdir(path.join(customRoot, 'user-folder'), { recursive: true })
    const defaultOrphan = path.join(defaultWorktreesRoot, 'orphan-11223344', 'stale-12345678')
    await fs.mkdir(defaultOrphan, { recursive: true })

    const provider = createWorkspaceStorageProvider({
      defaultWorktreesRoot,
      getSettings: async () => ({ ...DEFAULT_VCS_SETTINGS, worktreeRootDir: customRoot }),
      logger: logger as never
    })
    const ctx = createCallContext()

    const roots = await provider.getRoots(ctx)
    expect(roots.activeEnvironmentsRoot).toBe(customRoot)
    expect(roots.defaultEnvironmentsRoot).toBe(defaultWorktreesRoot)

    const manual = path.join(defaultWorktreesRoot, 'manual-11223344', 'checkout-55667788')
    await fs.mkdir(manual, { recursive: true })
    await fs.writeFile(path.join(manual, '.git'), 'gitdir: /external/git')
    const orphans = await provider.scanOrphanDirectories({ excludedPaths: [] }, ctx)
    expect(orphans).toEqual([defaultOrphan])

    const newFile = path.join(defaultOrphan, '.env')
    await fs.writeFile(newFile, 'keep')
    await expect(
      provider.removeOrphanDirectory({ path: defaultOrphan, protectedPaths: [] }, ctx)
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })
    expect(await fs.readFile(newFile, 'utf8')).toBe('keep')
    await fs.unlink(newFile)
    await expect(
      provider.removeOrphanDirectory(
        {
          path: defaultOrphan,
          protectedPaths: [],
          assertCurrent: () => {
            throw new Error('terminal entered')
          }
        },
        ctx
      )
    ).rejects.toThrow('terminal entered')
    await expect(fs.access(defaultOrphan)).resolves.toBeUndefined()
    await provider.removeOrphanDirectory({ path: defaultOrphan, protectedPaths: [] }, ctx)
    await expect(fs.access(defaultOrphan)).rejects.toThrow()
    await expect(fs.access(path.dirname(defaultOrphan))).resolves.toBeUndefined()
    await expect(fs.access(path.join(customRoot, 'user-folder'))).resolves.toBeUndefined()
  })
})
