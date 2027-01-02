import { ReadStream, renameSync, writeFileSync } from 'node:fs'
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { isWin } from '@main/core/platform'

import { iconFiles, inspectIconRoot } from '../iconFiles'
import { DirectoryScanLimit, ICON_LIMITS, IncompleteDiscovery } from '../types'
import { linuxMounts, mountedVolume, workspaceIconVolumeService } from '../WorkspaceIconVolumeService'

describe('workspace icon filesystem boundary', () => {
  let sandbox: string
  let project: string
  let outside: string

  beforeEach(async () => {
    sandbox = await realpath(await mkdtemp(join(tmpdir(), 'cherry-icon-files-')))
    project = join(sandbox, 'Project')
    outside = join(sandbox, 'other')
    await mkdir(project)
    await mkdir(outside)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(sandbox, { recursive: true, force: true })
  })

  async function reader(signal = new AbortController().signal) {
    const root = await inspectIconRoot(project, signal)
    expect(root).not.toBeNull()
    return iconFiles(root!, signal)
  }

  it('stops checking the rest of a root after an in-flight directory probe is cancelled', async () => {
    const controller = new AbortController()
    const online = vi.fn(async () => {
      controller.abort()
      return true
    })
    vi.spyOn(workspaceIconVolumeService, 'inspect').mockResolvedValue({ contains: () => true, online })
    expect(await inspectIconRoot(project, controller.signal)).toBeNull()
    expect(online).toHaveBeenCalledOnce()
  })

  it('excludes unanchored, device, network, volume and home paths', async () => {
    vi.spyOn(application, 'getPath').mockReturnValue(project)
    for (const path of [
      '.',
      'D:project',
      '\\\\?\\C:\\work',
      '\\\\.\\pipe\\test',
      '//host/share',
      parse(project).root,
      project
    ]) {
      expect(await inspectIconRoot(path, new AbortController().signal)).toBeNull()
    }
  })

  it('reads bounded binary bytes and invalidates a cached fingerprint after same-size replacement', async () => {
    const dir = join(project, 'Media')
    const file = join(dir, 'Logo.png')
    await mkdir(dir)
    const bytes = Buffer.from([0, 255, 13, 10])
    await writeFile(file, bytes)
    const files = await reader()
    const reserve = vi.fn()
    expect(await files.list('')).toEqual([{ name: 'Media', isDirectory: true }])
    expect(await files.list('Media')).toEqual([{ name: 'Logo.png', isDirectory: false }])
    expect(await files.read('Media/Logo.png', 3, reserve)).toBeNull()
    expect(reserve).not.toHaveBeenCalled()
    const result = await files.read('Media/Logo.png', 4, reserve)
    expect(result?.bytes).toEqual(bytes)
    expect(reserve).toHaveBeenCalledExactlyOnceWith(4)
    expect(await files.fingerprint('Media/Logo.png')).toBe(result?.fingerprint)
    await rename(file, join(dir, 'old'))
    await writeFile(file, 'abcd')
    expect(await files.fingerprint('Media/Logo.png')).not.toBe(result?.fingerprint)
  })

  it('keeps aliases, alternate streams and non-file candidates out of the project', async () => {
    const external = join(outside, 'icon.png')
    await writeFile(external, 'private')
    await link(external, join(project, 'hard.png'))
    await symlink(outside, join(project, 'assets'), isWin ? 'junction' : 'dir')
    const files = await reader()
    const reserve = vi.fn()
    expect(await inspectIconRoot(join(project, 'assets'), new AbortController().signal)).toBeNull()
    expect(await files.list('')).toEqual([{ name: 'hard.png', isDirectory: false }])
    expect(await files.list('assets')).toEqual([])
    await writeFile(join(project, 'icon.png'), 'abc')
    await mkdir(join(project, 'images'))
    expect(await files.list('icon.png')).toEqual([])
    for (const path of [
      external,
      '../other/icon.png',
      '..\\other\\icon.png',
      'assets/icon.png',
      'hard.png',
      'missing',
      'NUL.png',
      'icon.png::$DATA',
      'icon.png.',
      './icon.png',
      'images/../icon.png',
      'images',
      ''
    ]) {
      expect(await files.read(path, 100, reserve)).toBeNull()
      expect(await files.fingerprint(path)).toBeNull()
    }
    expect(reserve).not.toHaveBeenCalled()
  })

  it('never follows git pointers and excludes both forms of nested checkout', async () => {
    await writeFile(join(project, '.git'), 'gitdir: ../other')
    await writeFile(join(project, 'logo.png'), 'root')
    const files = await reader()
    const reserve = vi.fn()
    expect((await files.read('logo.png', 10, reserve))?.bytes.toString()).toBe('root')
    expect(await files.read('.git', 100, reserve)).toBeNull()
    for (const dir of ['worktree', 'repo', 'linked']) {
      await mkdir(join(project, dir))
      await writeFile(join(project, dir, 'logo.png'), 'nested')
      expect(await files.fingerprint(dir + '/logo.png')).toBeTruthy()
      const marker = join(project, dir, '.git')
      if (dir === 'worktree') await writeFile(marker, 'gitdir: ../other')
      else if (dir === 'repo') await mkdir(marker)
      else await symlink(outside, marker, isWin ? 'junction' : 'dir')
      expect(await files.list(dir)).toEqual([])
      expect(await files.read(dir + '/logo.png', 10, reserve)).toBeNull()
      expect(await files.fingerprint(dir + '/logo.png')).toBeNull()
    }
    expect(reserve).toHaveBeenCalledExactlyOnceWith(4)
  })

  it('discards an oversized directory even when the extra entry is filtered out', async () => {
    const files = await reader()
    await Promise.all(
      Array.from({ length: ICON_LIMITS.entriesPerDirectory }, (_, n) => writeFile(join(project, String(n)), ''))
    )
    expect(await files.list('')).toHaveLength(128)
    await symlink(outside, join(project, 'last'), isWin ? 'junction' : 'dir')
    await expect(files.list('')).rejects.toBeInstanceOf(DirectoryScanLimit)
  })

  it.each([0, 1])('charges overflow probes to the scan budget (extra tail entries: %i)', async (extra) => {
    const files = await reader()
    const count = ICON_LIMITS.entriesPerDirectory + 1
    await Promise.all(Array.from({ length: count }, (_, i) => writeFile(join(project, String(i)), '')))
    const remaining = ICON_LIMITS.entries % count
    await mkdir(join(project, 'tail'))
    for (let i = 0; i < remaining + extra; i++) await writeFile(join(project, 'tail', 'x'.repeat(90) + i), '')
    for (let i = 0; i < Math.floor(ICON_LIMITS.entries / count); i++) {
      await expect(files.list('')).rejects.toBeInstanceOf(DirectoryScanLimit)
    }
    if (!extra) expect(await files.list('tail')).toHaveLength(remaining)
    await expect(files.list('tail')).rejects.toMatchObject({ scope: 'scan' })
  })

  it('counts skipped links against the task budget before filtering the directory', async () => {
    const files = await reader()
    await Promise.all(
      Array.from({ length: 100 }, (_, n) => symlink(outside, join(project, String(n)), isWin ? 'junction' : 'dir'))
    )
    for (let i = 0; i < Math.floor(ICON_LIMITS.entries / 100); i++) expect(await files.list('')).toEqual([])
    await expect(files.list('')).rejects.toBeInstanceOf(DirectoryScanLimit)
  })

  it('invalidates queries after a root is replaced at the same path', async () => {
    const files = await reader()
    await rename(project, join(sandbox, 'old'))
    await mkdir(project)
    await writeFile(join(project, 'logo.png'), 'new')
    const reserve = vi.fn()
    await expect(files.list('')).rejects.toBeInstanceOf(IncompleteDiscovery)
    await expect(files.read('logo.png', 10, reserve)).rejects.toBeInstanceOf(IncompleteDiscovery)
    await expect(files.fingerprint('logo.png')).rejects.toBeInstanceOf(IncompleteDiscovery)
    expect(reserve).not.toHaveBeenCalled()
  })

  it('rejects a leaf swapped after opening instead of publishing stale bytes', async () => {
    const file = join(project, 'logo.png')
    await writeFile(file, 'old')
    const files = await reader()
    const read = files.read('logo.png', 10, () => {
      renameSync(file, join(project, 'old.png'))
      writeFileSync(file, 'new')
    })
    await expect(read).rejects.toBeInstanceOf(IncompleteDiscovery)
  })

  it('treats cancellation during a pending stream read as incomplete', async () => {
    const controller = new AbortController()
    const files = await reader(controller.signal)
    await writeFile(join(project, 'icon.png'), Buffer.alloc(128 * 1024))
    const read = ReadStream.prototype._read
    vi.spyOn(ReadStream.prototype, '_read').mockImplementationOnce(function (this: ReadStream, size) {
      read.call(this, size)
      controller.abort()
    })
    await expect(files.read('icon.png', ICON_LIMITS.imageBytes, vi.fn())).rejects.toBeInstanceOf(IncompleteDiscovery)
    expect(controller.signal.aborted).toBe(true)
  })

  it('preserves budget errors and cancels before dispatching more work', async () => {
    await writeFile(join(project, 'icon.png'), 'abc')
    const controller = new AbortController()
    const files = await reader(controller.signal)
    const budget = new Error('budget')
    await expect(
      files.read('icon.png', 3, () => {
        throw budget
      })
    ).rejects.toBe(budget)
    await expect(files.read('icon.png', 3, () => controller.abort())).rejects.toBeInstanceOf(IncompleteDiscovery)
    const reserve = vi.fn()
    await expect(files.read('icon.png', 3, reserve)).rejects.toThrow()
    await expect(files.fingerprint('icon.png')).rejects.toThrow()
    await expect(files.list('')).rejects.toThrow()
    expect(reserve).not.toHaveBeenCalled()
  })
})

it('rejects unknown, remote and nested mounts without confusing siblings or escaped spaces', () => {
  const mounts = linuxMounts(
    [
      '1 0 8:1 / / rw - ext4 /dev/a rw',
      '2 1 0:1 / /net rw - nfs host:/ rw',
      '3 1 0:2 / /mystery rw - unknown /dev/c rw',
      '4 1 8:1 /other /project/other\\040dir rw - ext4 /dev/a rw'
    ].join('\n')
  )
  expect(mountedVolume('/net/checkout', mounts)).toBeNull()
  expect(mountedVolume('/mystery/repo', mounts)).toBeNull()
  expect(mountedVolume('/project/other dir', mounts)).toBeNull()
  const guard = mountedVolume('/project', mounts)
  expect(guard?.contains('/project/other dir/a.png')).toBe(false)
  expect(guard?.contains('/project/other directory/a.png')).toBe(true)
  expect(() => linuxMounts('incomplete mount information')).toThrow(IncompleteDiscovery)
})
