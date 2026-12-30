import { existsSync, lstatSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const AGENT_ID = '11111111-1111-4111-8111-111111111111'
let agentsDataRoot = ''

const { serializeError } = await import('@main/ai/utils/serializeError')
const {
  AgentStorageRootError,
  assertAgentDataDirectory,
  assertAgentStorageDirectory,
  assertAgentStoragePath,
  createAgentDataDirectory,
  ensureAgentDataDirectory,
  removeAgentDataDirectory,
  removeAgentStorageSubdirectory
} = await import('../agentDataDirectory')

describe('agentDataDirectory', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    agentsDataRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-create-'))
  })

  afterEach(async () => {
    await rm(agentsDataRoot, { recursive: true, force: true })
  })

  it('creates real identity and memory paths', async () => {
    const result = await createAgentDataDirectory(agentsDataRoot, AGENT_ID)
    const agentPath = path.join(agentsDataRoot, AGENT_ID)

    expect(result).toBe(agentPath)
    expect(lstatSync(path.join(agentPath, 'SOUL.md')).isFile()).toBe(true)
    expect(lstatSync(path.join(agentPath, 'USER.md')).isFile()).toBe(true)
    expect(lstatSync(path.join(agentPath, 'memory')).isDirectory()).toBe(true)
    expect(await readFile(path.join(agentPath, 'SOUL.md'), 'utf-8')).toBe('')
  })

  it('converges when concurrent initializers create the same identity files', async () => {
    const agentPath = path.join(agentsDataRoot, AGENT_ID)
    await mkdir(path.join(agentPath, 'memory'), { recursive: true })

    await expect(
      Promise.all([
        ensureAgentDataDirectory(agentsDataRoot, AGENT_ID),
        ensureAgentDataDirectory(agentsDataRoot, AGENT_ID)
      ])
    ).resolves.toEqual([agentPath, agentPath])

    expect(lstatSync(path.join(agentPath, 'SOUL.md')).isFile()).toBe(true)
    expect(lstatSync(path.join(agentPath, 'USER.md')).isFile()).toBe(true)
  })

  it('removes only the requested managed storage subtree', async () => {
    const systemRoot = path.join(agentsDataRoot, 'system')
    const target = path.join(systemRoot, '2026-09-16', 'session-target')
    const sibling = path.join(systemRoot, '2026-09-16', 'session-sibling')
    await mkdir(target, { recursive: true })
    await mkdir(sibling, { recursive: true })
    await writeFile(path.join(target, 'agent-output.md'), 'target')
    await writeFile(path.join(sibling, 'agent-output.md'), 'sibling')

    await removeAgentStorageSubdirectory(systemRoot, target)

    expect(existsSync(target)).toBe(false)
    expect(await readFile(path.join(sibling, 'agent-output.md'), 'utf-8')).toBe('sibling')
  })

  it('treats a missing managed storage subtree as already removed', async () => {
    const systemRoot = path.join(agentsDataRoot, 'missing-system')
    const target = path.join(systemRoot, '2026-09-16', 'session-never-started')

    await expect(removeAgentStorageSubdirectory(systemRoot, target)).resolves.toBeUndefined()
  })

  it('refuses to remove the managed storage root itself', async () => {
    const systemRoot = path.join(agentsDataRoot, 'system')
    await mkdir(systemRoot)

    await expect(removeAgentStorageSubdirectory(systemRoot, systemRoot)).rejects.toThrow(
      /storage root or an outside path/
    )
    expect(existsSync(systemRoot)).toBe(true)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates a POSIX symbolic link.
  it.skipIf(process.platform === 'win32')('rejects an existing symlink target', async () => {
    const outside = path.join(agentsDataRoot, 'outside')
    await mkdir(outside)
    await symlink(outside, path.join(agentsDataRoot, AGENT_ID), 'dir')

    await expect(createAgentDataDirectory(agentsDataRoot, AGENT_ID)).rejects.toThrow(/symbolic link|already exists/)
  })

  it('accepts a symlinked or junction-backed managed root pointing to a real directory', async () => {
    const managedRoot = agentsDataRoot
    const outsideRoot = `${managedRoot}-outside`
    await mkdir(outsideRoot)
    await rm(managedRoot, { recursive: true })
    await symlink(outsideRoot, managedRoot, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      const result = await createAgentDataDirectory(managedRoot, AGENT_ID)
      expect(result).toBe(path.join(managedRoot, AGENT_ID))
      await expect(ensureAgentDataDirectory(managedRoot, AGENT_ID)).resolves.toBe(result)
      await expect(assertAgentDataDirectory(managedRoot, AGENT_ID)).resolves.toBe(result)
      await expect(
        assertAgentStorageDirectory(managedRoot, managedRoot, { allowLinkedRoot: true })
      ).resolves.toBeUndefined()
      await expect(removeAgentDataDirectory(managedRoot, AGENT_ID)).resolves.toBeUndefined()
      expect(existsSync(path.join(outsideRoot, AGENT_ID))).toBe(false)
    } finally {
      await rm(outsideRoot, { recursive: true, force: true })
    }
  })

  it('rejects a symlinked or junction-backed root when allowLinkedRoot is not enabled', async () => {
    const managedRoot = agentsDataRoot
    const outsideRoot = `${managedRoot}-outside`
    await mkdir(outsideRoot)
    await rm(managedRoot, { recursive: true })
    await symlink(outsideRoot, managedRoot, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      await expect(assertAgentStoragePath(managedRoot, managedRoot)).rejects.toMatchObject({
        name: 'AgentStorageRootError',
        reason: 'unsafe_link_root',
        i18nKey: 'agent_storage_root_invalid_link',
        errorSource: 'local',
        code: undefined
      })
      await expect(assertAgentStorageDirectory(managedRoot, managedRoot)).rejects.toBeInstanceOf(AgentStorageRootError)
    } finally {
      await rm(outsideRoot, { recursive: true, force: true })
    }
  })

  it('accepts a root with Windows junction lstat shape pointing to a real directory', async () => {
    const fileUtils = await import('@main/utils/file')
    const managedRoot = agentsDataRoot
    const outsideRoot = `${managedRoot}-junction-target`
    await mkdir(outsideRoot)
    await rm(managedRoot, { recursive: true })
    await symlink(outsideRoot, managedRoot, process.platform === 'win32' ? 'junction' : 'dir')
    const realLstat = fileUtils.lstat
    const spy = vi.spyOn(fileUtils, 'lstat').mockImplementation(async (target) => {
      const result = await realLstat(target)
      if (path.resolve(target) === path.resolve(managedRoot)) {
        return { ...result, isDirectory: false, isSymbolicLink: true }
      }
      return result
    })

    try {
      await expect(
        assertAgentStorageDirectory(managedRoot, managedRoot, { allowLinkedRoot: true })
      ).resolves.toBeUndefined()
      await expect(createAgentDataDirectory(managedRoot, AGENT_ID)).resolves.toBe(path.join(managedRoot, AGENT_ID))
    } finally {
      spy.mockRestore()
      await rm(outsideRoot, { recursive: true, force: true })
    }
  })

  it('rejects a dangling linked root without misreporting ENOENT', async () => {
    const managedRoot = agentsDataRoot
    const missingTarget = `${managedRoot}-missing`
    await rm(managedRoot, { recursive: true })
    await symlink(missingTarget, managedRoot, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(assertAgentStoragePath(managedRoot, managedRoot, { allowLinkedRoot: true })).rejects.toMatchObject({
      name: 'AgentStorageRootError',
      reason: 'dangling_link',
      i18nKey: 'agent_storage_root_invalid_link',
      errorSource: 'local',
      code: undefined
    })
    await expect(ensureAgentDataDirectory(managedRoot, AGENT_ID)).rejects.toMatchObject({
      name: 'AgentStorageRootError',
      reason: 'dangling_link',
      code: undefined
    })
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates a POSIX file symbolic link.
  it.skipIf(process.platform === 'win32')('rejects a linked root pointing to a regular file', async () => {
    const managedRoot = agentsDataRoot
    const fileTarget = `${managedRoot}-file`
    await writeFile(fileTarget, 'not a directory')
    await rm(managedRoot, { recursive: true })
    await symlink(fileTarget, managedRoot, 'file')

    try {
      await expect(assertAgentStoragePath(managedRoot, managedRoot, { allowLinkedRoot: true })).rejects.toMatchObject({
        name: 'AgentStorageRootError',
        reason: 'not_directory',
        i18nKey: 'agent_storage_root_not_directory',
        errorSource: 'local',
        code: undefined
      })
    } finally {
      await rm(fileTarget, { force: true })
    }
  })

  it('rejects a regular file occupying the managed root', async () => {
    const managedRoot = agentsDataRoot
    await rm(managedRoot, { recursive: true })
    await writeFile(managedRoot, 'not a directory')

    await expect(ensureAgentDataDirectory(managedRoot, AGENT_ID)).rejects.toMatchObject({
      name: 'AgentStorageRootError',
      reason: 'not_directory',
      i18nKey: 'agent_storage_root_not_directory',
      errorSource: 'local',
      code: undefined
    })
  })

  it('rejects a self-containing ancestor link and a filesystem root link', async () => {
    const dataDir = path.join(agentsDataRoot, 'Data')
    const nestedRoot = path.join(dataDir, 'Agents')
    await mkdir(dataDir)
    await symlink(dataDir, nestedRoot, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(assertAgentStoragePath(nestedRoot, nestedRoot, { allowLinkedRoot: true })).rejects.toMatchObject({
      name: 'AgentStorageRootError',
      reason: 'unsafe_link_root',
      i18nKey: 'agent_storage_root_invalid_link'
    })

    const fsRootLink = path.join(agentsDataRoot, 'fs-root-link')
    await symlink(path.parse(agentsDataRoot).root, fsRootLink, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(assertAgentStoragePath(fsRootLink, fsRootLink, { allowLinkedRoot: true })).rejects.toMatchObject({
      name: 'AgentStorageRootError',
      reason: 'unsafe_link_root',
      i18nKey: 'agent_storage_root_invalid_link'
    })
  })

  it('reports ENOENT for a missing root on assert and auto-creates it on demand', async () => {
    const missingRoot = path.join(agentsDataRoot, 'fresh-profile', 'Agents')

    await expect(assertAgentStoragePath(missingRoot, missingRoot, { allowLinkedRoot: true })).rejects.toMatchObject({
      name: 'AgentStorageRootError',
      reason: 'missing',
      i18nKey: 'agent_storage_root_inaccessible',
      code: 'ENOENT'
    })

    const agentPath = await ensureAgentDataDirectory(missingRoot, AGENT_ID)
    expect(lstatSync(agentPath).isDirectory()).toBe(true)
    expect(lstatSync(path.join(agentPath, 'memory')).isDirectory()).toBe(true)
  })

  it('still rejects symlinked descendants under both real and linked roots', async () => {
    const outsideTarget = `${agentsDataRoot}-escape-target`
    const linkedRoot = `${agentsDataRoot}-linked-root`
    const linkedTarget = `${agentsDataRoot}-linked-backing`
    await mkdir(outsideTarget, { recursive: true })
    await mkdir(linkedTarget, { recursive: true })
    await symlink(linkedTarget, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      for (const root of [agentsDataRoot, linkedRoot]) {
        const systemDir = path.join(root, 'system')
        await symlink(outsideTarget, systemDir, process.platform === 'win32' ? 'junction' : 'dir')
        await expect(assertAgentStorageDirectory(root, systemDir, { allowLinkedRoot: true })).rejects.toThrow(
          /symbolic link/
        )
        await rm(systemDir)

        const agentDir = path.join(root, AGENT_ID)
        await symlink(outsideTarget, agentDir, process.platform === 'win32' ? 'junction' : 'dir')
        await expect(assertAgentDataDirectory(root, AGENT_ID)).rejects.toThrow(/symbolic link/)
        await rm(agentDir)

        await mkdir(path.join(root, AGENT_ID), { recursive: true })
        await symlink(
          outsideTarget,
          path.join(root, AGENT_ID, 'memory'),
          process.platform === 'win32' ? 'junction' : 'dir'
        )
        await expect(assertAgentDataDirectory(root, AGENT_ID)).rejects.toThrow(/real directory/)
        await rm(path.join(root, AGENT_ID, 'memory'))

        if (process.platform !== 'win32') {
          await mkdir(path.join(root, AGENT_ID, 'memory'), { recursive: true })
          const outsideFile = path.join(outsideTarget, 'SOUL.md')
          await writeFile(outsideFile, 'escaped')
          await symlink(outsideFile, path.join(root, AGENT_ID, 'SOUL.md'), 'file')
          await expect(assertAgentDataDirectory(root, AGENT_ID)).rejects.toThrow(/real file/)
        }
        await rm(path.join(root, AGENT_ID), { recursive: true, force: true })
      }
    } finally {
      await rm(linkedRoot, { recursive: true, force: true })
      await rm(linkedTarget, { recursive: true, force: true })
      await rm(outsideTarget, { recursive: true, force: true })
    }
  })

  it('serializes AgentStorageRootError with local source and i18nKey for the renderer', () => {
    const serialized = serializeError(new AgentStorageRootError('dangling_link', agentsDataRoot))
    expect(serialized).toMatchObject({
      name: 'AgentStorageRootError',
      errorSource: 'local',
      reason: 'dangling_link',
      i18nKey: 'agent_storage_root_invalid_link'
    })
  })

  describe('assertAgentStorageDirectory', () => {
    it('accepts a real directory inside the root', async () => {
      const agentPath = path.join(agentsDataRoot, AGENT_ID)
      await mkdir(agentPath)

      await expect(assertAgentStorageDirectory(agentsDataRoot, agentPath)).resolves.toBeUndefined()
    })

    it('rejects a regular file at the target path', async () => {
      const filePath = path.join(agentsDataRoot, AGENT_ID)
      await writeFile(filePath, 'not a workspace')

      // assertAgentStoragePath only validates parents + containment, so a
      // regular file at the target passes it.
      await expect(assertAgentStorageDirectory(agentsDataRoot, filePath)).rejects.toThrow(/must be a real directory/)
    })

    it('rejects a missing target path', async () => {
      const agentPath = path.join(agentsDataRoot, AGENT_ID)

      await expect(assertAgentStorageDirectory(agentsDataRoot, agentPath)).rejects.toThrow()
    })
  })
})
