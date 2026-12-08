import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

import { MockMainPreferenceServiceExport } from '@test-mocks/main/PreferenceService'

import { application } from '@application'

import { inspectNotesRelocation, migrateNotesDirectory } from '../migrate'
import { scanNotesDirectory } from '../stats'
import { assertNotesRelocationPaths, isAllowedNotesDirectory, realPath } from '../validation'

vi.mock('../stats', { spy: true })

const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

function bindConfiguredNotesPath(dirPath: string): void {
  MockMainPreferenceServiceExport.preferenceService.get.mockImplementation((key: string) =>
    key === 'feature.notes.path' ? dirPath : ''
  )
}

async function migrateNotes(source: string, target: string, merge: boolean) {
  bindConfiguredNotesPath(source)
  const inspection = inspectNotesRelocation(source, target)
  if (!inspection.valid) {
    throw new Error('invalid inspection')
  }
  return migrateNotesDirectory(source, target, {
    merge,
    expectedSourceRealPath: inspection.sourceRealPath
  })
}

describe('notesRelocation', () => {
  let tempRoot: string
  let defaultNotesDir: string

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-relocation-'))
    defaultNotesDir = path.join(tempRoot, 'appdata', 'default-notes')
    fs.mkdirSync(defaultNotesDir, { recursive: true })
    fs.mkdirSync(path.join(tempRoot, 'appdata'), { recursive: true })
    fs.mkdirSync(path.join(tempRoot, 'files'), { recursive: true })
    vi.spyOn(application, 'getPath').mockImplementation((key: string) => {
      if (key === 'feature.notes.data') return defaultNotesDir
      if (key === 'sys.appdata') return path.join(tempRoot, 'appdata')
      if (key === 'feature.files.data') return path.join(tempRoot, 'files')
      throw new Error(`unexpected path key: ${key}`)
    })
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('copies notes into an empty target and verifies the result', async () => {
    const source = path.join(tempRoot, 'source-notes')
    const target = path.join(tempRoot, 'target-notes')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.mkdirSync(path.join(source, 'folder-a'))
    fs.writeFileSync(path.join(source, 'note-a.md'), '# A')
    fs.writeFileSync(path.join(source, 'folder-a', 'note-b.md'), '# B')
    fs.writeFileSync(path.join(source, 'image.png'), 'png')

    bindConfiguredNotesPath(source)
    const inspection = inspectNotesRelocation(source, target)
    expect(inspection.valid).toBe(true)
    if (!inspection.valid) return

    expect(inspection.source.markdownFileCount).toBe(2)
    expect(inspection.source.folderCount).toBe(1)

    const result = await migrateNotes(source, target, false)
    expect(result.target.markdownFileCount).toBe(2)
    expect(fs.existsSync(path.join(target, 'image.png'))).toBe(true)
    expect(fs.readFileSync(path.join(source, 'note-a.md'), 'utf8')).toBe('# A')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- This fixture needs POSIX chmod to deny writes.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'copies a readable, unwritable configured library through its physical path and keeps the originals',
    async () => {
      const source = path.join(tempRoot, 'read-only ')
      const target = path.join(tempRoot, 'target')
      fs.mkdirSync(source)
      fs.mkdirSync(target)
      fs.writeFileSync(path.join(source, 'note.md'), '# Restore me')
      fs.writeFileSync(path.join(source, 'attachment.txt'), 'attachment contents')
      fs.chmodSync(source, 0o555)
      try {
        expect(() => fs.accessSync(source, fs.constants.W_OK)).toThrow()
        bindConfiguredNotesPath(source)

        const inspection = inspectNotesRelocation(source, target)
        expect(inspection).toMatchObject({ valid: true, source: { markdownFileCount: 1, fileCount: 2 } })
        await migrateNotesDirectory(source, target, { merge: false, expectedSourceRealPath: realPath(source) })

        for (const root of [source, target]) {
          expect(fs.readFileSync(path.join(root, 'note.md'), 'utf8')).toBe('# Restore me')
          expect(fs.readFileSync(path.join(root, 'attachment.txt'), 'utf8')).toBe('attachment contents')
        }
      } finally {
        fs.chmodSync(source, 0o755)
      }
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- The named system roots are POSIX paths.
  it.skipIf(process.platform === 'win32')(
    'rejects the physical location of a named system root before scanning',
    async () => {
      const source = path.join(tempRoot, 'physical-etc')
      const target = path.join(tempRoot, 'target')
      fs.mkdirSync(source)
      fs.mkdirSync(target)
      fs.writeFileSync(path.join(source, 'note.md'), '# System fixture')
      bindConfiguredNotesPath(source)

      const nativeRealpath = fs.realpathSync.native
      const physicalSource = realPath(source)
      vi.spyOn(fs.realpathSync, 'native').mockImplementation((value, options) => {
        return value === '/etc' ? physicalSource : nativeRealpath(value, options)
      })

      expect(isAllowedNotesDirectory(source)).toBe(true)
      vi.mocked(scanNotesDirectory).mockClear()
      expect(inspectNotesRelocation(source, target)).toEqual({ valid: false, reason: 'invalid_target' })
      await expect(
        migrateNotesDirectory(source, target, { merge: false, expectedSourceRealPath: physicalSource })
      ).rejects.toMatchObject({ code: 'NOTES_RELOCATION_INVALID', message: 'invalid_target' })
      expect(scanNotesDirectory).not.toHaveBeenCalled()
      expect(fs.readdirSync(target)).toEqual([])
    }
  )

  it.each([
    ['missing', 'source_missing'],
    ['file', 'source_not_directory']
  ])('reports the inspect reason when the configured source is %s', (kind, reason) => {
    const source = path.join(tempRoot, 'source')
    const target = path.join(tempRoot, 'target')
    fs.mkdirSync(target)
    if (kind === 'file') fs.writeFileSync(source, 'not a directory')
    bindConfiguredNotesPath(source)

    expect(inspectNotesRelocation(source, target)).toEqual({ valid: false, reason })
  })

  it('copies from the default working root when the configured path is missing', async () => {
    const target = path.join(tempRoot, 'target')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(defaultNotesDir, 'fallback.md'), '# Default library')
    bindConfiguredNotesPath(path.join(tempRoot, 'unavailable'))

    const inspection = inspectNotesRelocation(defaultNotesDir, target)
    expect(inspection.valid).toBe(true)
    await migrateNotesDirectory(defaultNotesDir, target, {
      merge: false,
      expectedSourceRealPath: realPath(defaultNotesDir)
    })
    expect(fs.readFileSync(path.join(target, 'fallback.md'), 'utf8')).toBe('# Default library')
  })

  it.each(['configuration', 'physical path'])('leaves the target empty after the %s changes', async (change) => {
    const original = path.join(tempRoot, 'original')
    const replacement = path.join(tempRoot, 'replacement')
    const configured = path.join(tempRoot, 'configured')
    const target = path.join(tempRoot, 'target')
    for (const directory of [original, replacement, target]) fs.mkdirSync(directory)
    fs.writeFileSync(path.join(original, 'original.md'), '# Original')
    fs.writeFileSync(path.join(replacement, 'replacement.md'), '# Replacement')
    fs.symlinkSync(original, configured, directoryLinkType)
    bindConfiguredNotesPath(configured)
    const inspection = inspectNotesRelocation(configured, target)
    if (!inspection.valid) throw new Error(inspection.reason)

    if (change === 'configuration') {
      bindConfiguredNotesPath(replacement)
    } else {
      fs.unlinkSync(configured)
      fs.symlinkSync(replacement, configured, directoryLinkType)
    }
    await expect(
      migrateNotesDirectory(configured, target, { merge: false, expectedSourceRealPath: inspection.sourceRealPath })
    ).rejects.toMatchObject({ code: 'NOTES_RELOCATION_INVALID', message: 'stale_source' })
    expect(fs.readdirSync(target)).toEqual([])
  })

  it.each(['appdata', 'files', 'alias', 'parent'])(
    'rejects a configured %s source before scanning or copying',
    async (kind) => {
      const protectedNotes = path.join(tempRoot, 'appdata', 'old-profile', 'Data', 'Notes')
      fs.mkdirSync(protectedNotes, { recursive: true })
      fs.writeFileSync(path.join(protectedNotes, 'private.md'), '# Private')
      fs.writeFileSync(path.join(tempRoot, 'files', 'private.md'), '# Managed attachment')
      const alias = path.join(tempRoot, 'alias')
      if (kind === 'alias') fs.symlinkSync(protectedNotes, alias, directoryLinkType)
      const source = { appdata: protectedNotes, files: path.join(tempRoot, 'files'), alias, parent: tempRoot }[kind]!
      // The target must be outside the managed parent so overlap alone cannot reject the source.
      const target = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-target-'))
      bindConfiguredNotesPath(source)
      try {
        vi.mocked(scanNotesDirectory).mockClear()
        expect(inspectNotesRelocation(source, target)).toEqual({ valid: false, reason: 'invalid_target' })
        await expect(
          migrateNotesDirectory(source, target, { merge: false, expectedSourceRealPath: realPath(source) })
        ).rejects.toMatchObject({ code: 'NOTES_RELOCATION_INVALID' })
        expect(scanNotesDirectory).not.toHaveBeenCalled()
        expect(fs.readdirSync(target)).toEqual([])
      } finally {
        fs.rmSync(target, { recursive: true, force: true })
      }
    }
  )

  it('rejects migration when target already contains non-markdown files without merge', async () => {
    const source = path.join(tempRoot, 'source-notes-non-md')
    const target = path.join(tempRoot, 'target-notes-non-md')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'note.md'), '# Source')
    fs.writeFileSync(path.join(target, 'image.png'), 'png')

    await expect(migrateNotes(source, target, false)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_TARGET_NOT_EMPTY'
    })
  })

  it('rejects migration when target already contains markdown files without merge', async () => {
    const source = path.join(tempRoot, 'source-notes-2')
    const target = path.join(tempRoot, 'target-notes-2')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'note.md'), '# Source')
    fs.writeFileSync(path.join(target, 'existing.md'), '# Existing')

    await expect(migrateNotes(source, target, false)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_TARGET_NOT_EMPTY'
    })
  })

  it('rejects non-merge migration when an unexpected file appears in the target during copy', async () => {
    const source = path.join(tempRoot, 'source-notes-race')
    const target = path.join(tempRoot, 'target-notes-race')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'note.md'), '# Source')

    const copyFile = fs.promises.copyFile
    const copyFileSpy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
      await copyFile(from, to, mode)
      fs.writeFileSync(path.join(target, 'extra.md'), 'from sync client')
    })

    await expect(migrateNotes(source, target, false)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_TARGET_NOT_EMPTY'
    })
    copyFileSpy.mockRestore()
  })

  it('merges source notes into a target that already has markdown files', async () => {
    const source = path.join(tempRoot, 'source-notes-3')
    const target = path.join(tempRoot, 'target-notes-3')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'new-note.md'), '# New')
    fs.writeFileSync(path.join(target, 'existing.md'), '# Existing')

    const result = await migrateNotes(source, target, true)
    expect(result.target.markdownFileCount).toBe(2)
    expect(fs.readFileSync(path.join(target, 'new-note.md'), 'utf8')).toBe('# New')
  })

  it('merges when the target only contains non-markdown files', async () => {
    const source = path.join(tempRoot, 'source-notes-5')
    const target = path.join(tempRoot, 'target-notes-5')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'note.md'), '# New')
    fs.writeFileSync(path.join(target, 'image.png'), 'png')

    const result = await migrateNotes(source, target, true)
    expect(result.target.markdownFileCount).toBe(1)
    expect(fs.readFileSync(path.join(target, 'image.png'), 'utf8')).toBe('png')
  })

  it('fails merge verification when a new file lands with the wrong size', async () => {
    const source = path.join(tempRoot, 'source-notes-verify')
    const target = path.join(tempRoot, 'target-notes-verify')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'new-note.md'), '# New content')
    fs.writeFileSync(path.join(target, 'existing.txt'), 'keep')

    const copyFile = fs.promises.copyFile
    const copyFileSpy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to) => {
      await copyFile(from, to)
      if (String(to).endsWith('new-note.md')) {
        await fs.promises.writeFile(to, '# short')
      }
    })

    await expect(migrateNotes(source, target, true)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_VERIFY_FAILED'
    })
    copyFileSpy.mockRestore()
  })

  it('rejects merge when the same relative path exists with different content', async () => {
    const source = path.join(tempRoot, 'source-notes-4')
    const target = path.join(tempRoot, 'target-notes-4')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'conflict.md'), '# Source')
    fs.writeFileSync(path.join(target, 'conflict.md'), '# Existing')
    fs.writeFileSync(path.join(source, 'added.md'), '# Added')

    await expect(migrateNotes(source, target, true)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_MERGE_CONFLICT'
    })
  })

  it('rejects merge when the target entry is a symlink to a missing outside file', async () => {
    const source = path.join(tempRoot, 'source-notes-broken-symlink')
    const target = path.join(tempRoot, 'target-notes-broken-symlink')
    const outside = path.join(tempRoot, 'outside-broken-symlink')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'note.md'), '# Source')
    fs.writeFileSync(path.join(target, 'existing.md'), '# Existing')
    fs.symlinkSync(path.join(outside, 'missing.md'), path.join(target, 'note.md'))

    await expect(migrateNotes(source, target, true)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_MERGE_CONFLICT'
    })
    expect(fs.existsSync(path.join(outside, 'missing.md'))).toBe(false)
  })

  it('rejects merge when the same relative path exists with same-sized different content', async () => {
    const source = path.join(tempRoot, 'source-notes-same-size')
    const target = path.join(tempRoot, 'target-notes-same-size')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'conflict.md'), 'aaaa')
    fs.writeFileSync(path.join(target, 'conflict.md'), 'bbbb')

    await expect(migrateNotes(source, target, true)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_MERGE_CONFLICT'
    })
  })

  it('rejects migration when the target contains a pre-existing symlinked directory', async () => {
    const source = path.join(tempRoot, 'source-notes-symlink-dest')
    const target = path.join(tempRoot, 'target-notes-symlink-dest')
    const outside = path.join(tempRoot, 'outside-symlink-dest')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.mkdirSync(outside)
    fs.mkdirSync(path.join(source, 'folder-a'))
    fs.writeFileSync(path.join(source, 'folder-a', 'note.md'), '# A')
    fs.symlinkSync(outside, path.join(target, 'folder-a'), directoryLinkType)

    await expect(migrateNotes(source, target, false)).rejects.toThrow(/Destination is a symlink/)
    expect(fs.existsSync(path.join(outside, 'note.md'))).toBe(false)
  })

  it('copies into the physical directory when the selected target root is a symlink', async () => {
    const source = path.join(tempRoot, 'source-notes-symlink-root')
    const physical = path.join(tempRoot, 'physical-symlink-root')
    const target = path.join(tempRoot, 'target-link-symlink-root')
    fs.mkdirSync(source)
    fs.mkdirSync(physical)
    fs.writeFileSync(path.join(source, 'note.md'), '# A')
    fs.symlinkSync(physical, target, directoryLinkType)

    const result = await migrateNotes(source, target, false)

    expect(fs.existsSync(path.join(physical, 'note.md'))).toBe(true)
    expect(result.target.markdownFileCount).toBe(1)
  })

  it('copies into the physical directory when the target has a symlinked ancestor', async () => {
    const source = path.join(tempRoot, 'source-notes-symlink-ancestor')
    const physicalRoot = path.join(tempRoot, 'physical-symlink-ancestor')
    const target = path.join(physicalRoot, 'link', 'notes')
    fs.mkdirSync(source)
    fs.mkdirSync(path.join(physicalRoot, 'real', 'notes'), { recursive: true })
    fs.writeFileSync(path.join(source, 'note.md'), '# A')
    fs.symlinkSync(path.join(physicalRoot, 'real'), path.join(physicalRoot, 'link'), directoryLinkType)

    const result = await migrateNotes(source, target, false)

    expect(fs.existsSync(path.join(physicalRoot, 'real', 'notes', 'note.md'))).toBe(true)
    expect(result.target.markdownFileCount).toBe(1)
  })

  it('rejects migration when the target symlink resolves to a protected directory', async () => {
    const source = path.join(tempRoot, 'source-notes-symlink-protected')
    const target = path.join(tempRoot, 'target-link-symlink-protected')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'note.md'), '# A')
    fs.symlinkSync(path.join(tempRoot, 'files'), target, directoryLinkType)

    await expect(
      migrateNotesDirectory(source, target, {
        merge: false,
        expectedSourceRealPath: realPath(source)
      })
    ).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_INVALID'
    })
    expect(fs.existsSync(path.join(tempRoot, 'files', 'note.md'))).toBe(false)
  })

  it('rejects the managed files root as a notes target', () => {
    const source = path.join(tempRoot, 'source-notes-protected')
    const filesRoot = path.join(tempRoot, 'files')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'note.md'), '# Note')

    expect(() => assertNotesRelocationPaths(source, filesRoot)).toThrow()
  })

  it('allows a notes directory whose path only shares a prefix with app data', () => {
    const siblingTarget = path.join(tempRoot, 'appdata-notes')
    fs.mkdirSync(siblingTarget)

    expect(isAllowedNotesDirectory(siblingTarget)).toBe(true)
    expect(isAllowedNotesDirectory(path.join(tempRoot, 'appdata'))).toBe(false)
  })

  it('rejects a target nested inside the application data directory', () => {
    const source = path.join(tempRoot, 'source-notes-appdata')
    const nestedTarget = path.join(tempRoot, 'appdata', 'nested-notes')
    fs.mkdirSync(source)
    fs.mkdirSync(nestedTarget, { recursive: true })
    fs.writeFileSync(path.join(source, 'note.md'), '# Note')

    expect(() => assertNotesRelocationPaths(source, nestedTarget)).toThrow()
  })

  it('rejects merge when an external file lands before copy with same-sized different content', async () => {
    const source = path.join(tempRoot, 'source-notes-merge-late')
    const target = path.join(tempRoot, 'target-notes-merge-late')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'new-note.md'), 'aaaa')
    fs.writeFileSync(path.join(target, 'existing.md'), '# Existing')

    const originalCopyFile = fs.promises.copyFile.bind(fs.promises)
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode?) => {
      if (String(from).endsWith('new-note.md')) {
        fs.writeFileSync(String(to), 'bbbb')
      }
      return originalCopyFile(from, to, mode)
    })

    await expect(migrateNotes(source, target, true)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_VERIFY_FAILED'
    })
    expect(fs.readFileSync(path.join(target, 'new-note.md'), 'utf8')).toBe('bbbb')
  })

  it('rejects non-merge migration when the target gains a file during copying', async () => {
    const source = path.join(tempRoot, 'source-notes-late-target')
    const target = path.join(tempRoot, 'target-notes-late-target')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'first.md'), '# first')
    fs.writeFileSync(path.join(source, 'second.md'), '# second')

    const originalCopyFile = fs.promises.copyFile.bind(fs.promises)
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode?) => {
      if (String(from).endsWith('second.md')) {
        fs.writeFileSync(String(to), 'late arrival')
      }
      return originalCopyFile(from, to, mode)
    })

    await expect(migrateNotes(source, target, false)).rejects.toMatchObject({
      code: 'NOTES_RELOCATION_TARGET_NOT_EMPTY'
    })
    expect(fs.readFileSync(path.join(target, 'second.md'), 'utf8')).toBe('late arrival')
  })
})
