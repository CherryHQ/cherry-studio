import type * as FsModule from 'node:fs'
import * as os from 'node:os'
import { resolve as resolvePath } from 'node:path'
import * as path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as FileOperationsModule from '@main/utils/fileOperations'
import type * as MarkdownParserModule from '@main/utils/markdownParser'
import { SKILL_DIRECTORY_CONTENT_HASH_PREFIX } from '@shared/utils/skillMarketplace'

const mockPathExists = vi.fn()
const mockCopyDirectoryRecursive = vi.fn()
const mockDeleteDirectoryRecursive = vi.fn()
const mockFsRename = vi.fn()
const mockFsLstat = vi.fn()
const mockFsReaddir = vi.fn()
const mockFsReadFile = vi.fn()
const mockFindSkillMdPath = vi.fn()

vi.mock('@main/utils/legacyFile', () => ({
  pathExists: (...args: unknown[]) => mockPathExists(...args)
}))

vi.mock('@main/utils/fileOperations', () => ({
  copyDirectoryRecursive: (...args: unknown[]) => mockCopyDirectoryRecursive(...args),
  deleteDirectoryRecursive: (...args: unknown[]) => mockDeleteDirectoryRecursive(...args)
}))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  return {
    ...actual,
    promises: {
      ...actual.promises,
      rename: (...args: unknown[]) => mockFsRename(...args),
      lstat: (...args: unknown[]) => mockFsLstat(...args),
      readdir: (...args: unknown[]) => mockFsReaddir(...args),
      readFile: (...args: unknown[]) => mockFsReadFile(...args)
    }
  }
})

vi.mock('@main/utils/markdownParser', () => ({
  findSkillMdPath: (...args: unknown[]) => mockFindSkillMdPath(...args)
}))

const { SkillInstaller } = await import('../SkillInstaller')

describe('SkillInstaller', () => {
  let installer: InstanceType<typeof SkillInstaller>

  beforeEach(() => {
    vi.clearAllMocks()
    mockDeleteDirectoryRecursive.mockReset().mockResolvedValue(undefined)
    mockFsLstat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    mockFindSkillMdPath.mockResolvedValue(resolvePath('/global-skills/my-skill/SKILL.md'))
    mockFsReadFile.mockResolvedValue('# skill')
    installer = new SkillInstaller()
  })

  describe('install', () => {
    beforeEach(() => {
      vi.spyOn(installer, 'computeDirectoryHash').mockResolvedValue('same-hash')
    })

    it('should skip copy when source and destination resolve to the same path', async () => {
      await installer.install(resolvePath('/global-skills/my-skill'), resolvePath('/global-skills/my-skill'))

      expect(mockPathExists).not.toHaveBeenCalled()
      expect(mockCopyDirectoryRecursive).not.toHaveBeenCalled()
      expect(mockFsRename).not.toHaveBeenCalled()
    })

    it('should copy when source and destination are different', async () => {
      mockPathExists.mockResolvedValue(false)
      mockCopyDirectoryRecursive.mockResolvedValue(undefined)

      await installer.install(resolvePath('/tmp/my-skill'), resolvePath('/global-skills/my-skill'))

      expect(mockCopyDirectoryRecursive).toHaveBeenCalledWith(
        resolvePath('/tmp/my-skill'),
        resolvePath('/global-skills/my-skill')
      )
    })

    it('keeps the old skill recoverable until a prepared install is committed', async () => {
      mockPathExists.mockResolvedValue(true)
      mockCopyDirectoryRecursive.mockResolvedValue(undefined)
      mockFsRename.mockResolvedValue(undefined)

      const prepared = await installer.prepareInstall(
        resolvePath('/tmp/my-skill'),
        resolvePath('/global-skills/my-skill')
      )

      expect(mockFsRename).toHaveBeenCalledTimes(1)
      expect(mockFsRename).toHaveBeenCalledWith(
        resolvePath('/global-skills/my-skill'),
        resolvePath('/global-skills/.my-skill.bak')
      )

      await prepared.commit()

      expect(mockFsRename).toHaveBeenNthCalledWith(
        2,
        resolvePath('/global-skills/.my-skill.bak'),
        resolvePath('/global-skills/.my-skill.cleanup')
      )
    })

    it('restores the old skill when a prepared install is rolled back', async () => {
      mockPathExists.mockResolvedValue(true)
      mockCopyDirectoryRecursive.mockResolvedValue(undefined)
      mockFsRename.mockResolvedValue(undefined)
      mockDeleteDirectoryRecursive.mockResolvedValue(undefined)

      const prepared = await installer.prepareInstall(
        resolvePath('/tmp/my-skill'),
        resolvePath('/global-skills/my-skill')
      )
      await prepared.rollback()

      expect(mockDeleteDirectoryRecursive).toHaveBeenCalledWith(resolvePath('/global-skills/my-skill'))
      expect(mockFsRename).toHaveBeenNthCalledWith(
        2,
        resolvePath('/global-skills/.my-skill.bak'),
        resolvePath('/global-skills/my-skill')
      )
      expect(mockFsRename).not.toHaveBeenCalledWith(
        resolvePath('/global-skills/.my-skill.bak'),
        resolvePath('/global-skills/.my-skill.cleanup')
      )
    })

    it('keeps the verified replacement when committed-backup cleanup is interrupted', async () => {
      mockPathExists.mockResolvedValue(true)
      mockCopyDirectoryRecursive.mockResolvedValue(undefined)
      mockFsRename.mockResolvedValue(undefined)
      mockDeleteDirectoryRecursive.mockRejectedValue(new Error('cleanup interrupted'))

      await expect(
        installer.install(resolvePath('/tmp/my-skill'), resolvePath('/global-skills/my-skill'))
      ).resolves.toBeUndefined()

      expect(mockFsRename).toHaveBeenCalledTimes(2)
      expect(mockFsRename).not.toHaveBeenCalledWith(
        resolvePath('/global-skills/.my-skill.bak'),
        resolvePath('/global-skills/my-skill')
      )
      expect(mockDeleteDirectoryRecursive).not.toHaveBeenCalledWith(resolvePath('/global-skills/my-skill'))
    })

    it('restores the previous skill when committing the prepared replacement fails', async () => {
      mockPathExists.mockResolvedValue(true)
      mockCopyDirectoryRecursive.mockResolvedValue(undefined)
      mockFsRename
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('commit failed'))
        .mockResolvedValueOnce(undefined)

      await expect(
        installer.install(resolvePath('/tmp/my-skill'), resolvePath('/global-skills/my-skill'))
      ).rejects.toThrow('commit failed')

      expect(mockDeleteDirectoryRecursive).toHaveBeenCalledWith(resolvePath('/global-skills/my-skill'))
      expect(mockFsRename).toHaveBeenNthCalledWith(
        3,
        resolvePath('/global-skills/.my-skill.bak'),
        resolvePath('/global-skills/my-skill')
      )
    })

    it('keeps the original skill when moving it to the backup path fails', async () => {
      mockPathExists.mockResolvedValue(true)
      mockFsRename.mockRejectedValue(new Error('rename failed'))

      await expect(
        installer.install(resolvePath('/tmp/my-skill'), resolvePath('/global-skills/my-skill'))
      ).rejects.toThrow('rename failed')

      expect(mockCopyDirectoryRecursive).not.toHaveBeenCalled()
      expect(mockDeleteDirectoryRecursive).not.toHaveBeenCalled()
    })

    it('restores the previous skill when the copied destination is incomplete', async () => {
      mockPathExists.mockResolvedValue(true)
      mockCopyDirectoryRecursive.mockResolvedValue(undefined)
      mockFsRename.mockResolvedValue(undefined)
      vi.mocked(installer.computeDirectoryHash)
        .mockResolvedValueOnce('source-hash')
        .mockRejectedValueOnce(new Error('SKILL.md not found'))

      await expect(
        installer.install(resolvePath('/tmp/my-skill'), resolvePath('/global-skills/my-skill'))
      ).rejects.toThrow('SKILL.md not found')

      expect(mockDeleteDirectoryRecursive).toHaveBeenCalledWith(resolvePath('/global-skills/my-skill'))
      expect(mockFsRename).toHaveBeenNthCalledWith(
        2,
        resolvePath('/global-skills/.my-skill.bak'),
        resolvePath('/global-skills/my-skill')
      )
    })

    it('restores the previous skill when the copied descriptor differs from the source', async () => {
      mockPathExists.mockResolvedValue(true)
      mockCopyDirectoryRecursive.mockResolvedValue(undefined)
      mockFsRename.mockResolvedValue(undefined)
      vi.mocked(installer.computeDirectoryHash)
        .mockResolvedValueOnce('source-hash')
        .mockResolvedValueOnce('corrupted-hash')

      await expect(
        installer.install(resolvePath('/tmp/my-skill'), resolvePath('/global-skills/my-skill'))
      ).rejects.toThrow('Installed skill content did not match the source')

      expect(mockDeleteDirectoryRecursive).toHaveBeenCalledWith(resolvePath('/global-skills/my-skill'))
      expect(mockFsRename).toHaveBeenNthCalledWith(
        2,
        resolvePath('/global-skills/.my-skill.bak'),
        resolvePath('/global-skills/my-skill')
      )
    })
  })

  it('uses a versioned full-directory hash as the persisted content baseline', async () => {
    mockFsReaddir.mockImplementation(async (directory: string) => {
      if (path.basename(directory) === 'scripts') {
        return [{ name: 'run.sh' }]
      }
      return [{ name: 'SKILL.md' }, { name: 'scripts' }]
    })
    mockFsLstat.mockImplementation(async (entryPath: string) => ({
      isSymbolicLink: () => false,
      isDirectory: () => path.basename(entryPath) === 'scripts',
      isFile: () => path.basename(entryPath) !== 'scripts'
    }))
    mockFsReadFile.mockImplementation(async (filePath: string) => {
      if (path.basename(filePath) === 'SKILL.md') return Buffer.from('# same descriptor')
      return Buffer.from(filePath.startsWith(resolvePath('/source/')) ? 'complete script' : 'truncated script')
    })
    mockFindSkillMdPath.mockImplementation(async (directory: string) => path.join(directory, 'SKILL.md'))

    const sourceHash = await installer.computeContentHash(resolvePath('/source/skill'))
    const installedHash = await installer.computeContentHash(resolvePath('/installed/skill'))

    expect(sourceHash).toMatch(new RegExp(`^${SKILL_DIRECTORY_CONTENT_HASH_PREFIX}[a-f0-9]{64}$`))
    expect(installedHash).not.toBe(sourceHash)
  })

  it('recovers every hidden backup before reconciliation can prune the catalog', async () => {
    mockFsReaddir.mockResolvedValue([
      { name: '.first.bak', isDirectory: () => true },
      { name: 'ordinary', isDirectory: () => true }
    ])
    mockFsLstat.mockResolvedValue({ isDirectory: () => true })
    mockPathExists.mockResolvedValue(false)
    mockFsRename.mockResolvedValue(undefined)

    await installer.recoverInterruptedInstalls(resolvePath('/global-skills'))

    expect(mockFsRename).toHaveBeenCalledWith(
      resolvePath('/global-skills/.first.bak'),
      resolvePath('/global-skills/first')
    )
  })

  it('cleans a committed backup without replacing the installed skill', async () => {
    mockFsReaddir.mockResolvedValue([
      { name: '.first.cleanup', isDirectory: () => true },
      { name: 'first', isDirectory: () => true }
    ])
    mockDeleteDirectoryRecursive.mockResolvedValue(undefined)

    await installer.recoverInterruptedInstalls(resolvePath('/global-skills'))

    expect(mockDeleteDirectoryRecursive).toHaveBeenCalledWith(resolvePath('/global-skills/.first.cleanup'))
    expect(mockFsRename).not.toHaveBeenCalled()
  })
})

describe('real directory hash contract', () => {
  it('ignores the outer root and skipped symlinks but includes files outside SKILL.md', async () => {
    const fs = await vi.importActual<typeof FsModule>('node:fs')
    const files = await vi.importActual<typeof FileOperationsModule>('@main/utils/fileOperations')
    const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
    mockFsReaddir.mockImplementation(fs.promises.readdir)
    mockFsLstat.mockImplementation(fs.promises.lstat)
    mockFsReadFile.mockImplementation(fs.promises.readFile)
    mockFindSkillMdPath.mockImplementation(parser.findSkillMdPath)
    mockCopyDirectoryRecursive.mockImplementation(files.copyDirectoryRecursive)
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'skill-hash-contract-'))
    try {
      const source = path.join(root, 'outer-one')
      const renamed = path.join(root, 'outer-two')
      await fs.promises.mkdir(path.join(source, 'scripts'), { recursive: true })
      await fs.promises.writeFile(path.join(source, 'SKILL.md'), '# same descriptor')
      await fs.promises.writeFile(path.join(source, 'scripts', 'run.sh'), 'echo original')
      await fs.promises.writeFile(path.join(root, 'external.txt'), 'not copied')
      await fs.promises.symlink(path.join(root, 'external.txt'), path.join(source, 'linked.txt'))
      await files.copyDirectoryRecursive(source, renamed)
      const installer = new SkillInstaller()
      const hash = await installer.computeDirectoryHash(source)
      expect(await installer.computeDirectoryHash(renamed)).toBe(hash)
      expect(fs.existsSync(path.join(renamed, 'linked.txt'))).toBe(false)
      await fs.promises.writeFile(path.join(root, 'external.txt'), 'changed external target')
      expect(await installer.computeDirectoryHash(source)).toBe(hash)
      await fs.promises.writeFile(path.join(renamed, 'scripts', 'run.sh'), 'echo changed')
      expect(await installer.computeDirectoryHash(renamed)).not.toBe(hash)
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true })
    }
  })
})
