import { createHook } from 'node:async_hooks'
import { lstat, mkdir, mkdtempDisposable, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { isWin } from '@main/core/platform'

import { IncompleteDiscovery } from '../types'
import { readWindowsDirectory } from '../windowsIconDirectory'

describe.runIf(isWin)('Windows workspace icon directory handles', { tags: ['native/windows'] }, () => {
  const signal = new AbortController().signal

  it('refuses a junction at any depth even when it leads to the expected directory', async () => {
    await using sandbox = await mkdtempDisposable(join(tmpdir(), 'icon-junction-'))
    const base = await realpath(sandbox.path)
    const project = join(base, 'project')
    const alias = join(base, 'alias')
    await mkdir(join(project, 'assets'), { recursive: true })
    await symlink(project, alias, 'junction')

    for (const child of ['', 'assets']) {
      const expected = await lstat(join(project, child), { bigint: true })
      await expect(readWindowsDirectory(join(alias, child), expected, 1, signal)).rejects.toBeInstanceOf(
        IncompleteDiscovery
      )
    }
  })

  it('rejects a replaced directory and a stale volume or creation time', async () => {
    await using sandbox = await mkdtempDisposable(join(tmpdir(), 'icon-identity-'))
    const base = await realpath(sandbox.path)
    const project = join(base, 'project')
    await mkdir(project)
    const old = await lstat(project, { bigint: true })
    await rename(project, join(base, 'removed'))
    await mkdir(project)
    const current = await lstat(project, { bigint: true })
    for (const field of ['ino', 'dev', 'birthtimeNs'] as const) {
      const value = field === 'ino' ? old.ino : current[field] + 1n
      const stale = Object.assign(await lstat(project, { bigint: true }), { [field]: value })
      await expect(readWindowsDirectory(project, stale, 0, signal)).rejects.toBeInstanceOf(IncompleteDiscovery)
    }
    expect(await readWindowsDirectory(project, current, 0, signal)).toEqual([])
  })

  it('keeps long UTF-16 names across batches and counts filtered junctions in the limit', async () => {
    await using sandbox = await mkdtempDisposable(join(tmpdir(), 'icon-list-'))
    const base = await realpath(sandbox.path)
    const project = join(base, '图标')
    await mkdir(join(project, 'assets'), { recursive: true })
    await symlink(base, join(project, 'alias'), 'junction')
    const names = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + '🍒'.repeat(124) + '.png')
    await Promise.all(names.map((name) => writeFile(join(project, name), '')))
    const expected = await lstat(project, { bigint: true })
    const count = names.length + 2
    await expect(readWindowsDirectory(project, expected, count - 1, signal)).rejects.toBeInstanceOf(IncompleteDiscovery)
    const entries = await readWindowsDirectory(project, expected, count, signal)
    expect(entries).toHaveLength(count)
    expect(entries).toEqual(
      expect.arrayContaining([
        { name: 'assets', isDirectory: true },
        { name: '', isDirectory: false },
        ...names.map((name) => ({ name, isDirectory: false }))
      ])
    )
  })

  it.each(['before', 'during'])('stops dispatching when cancelled %s directory enumeration', async (timing) => {
    await using sandbox = await mkdtempDisposable(join(tmpdir(), 'icon-batch-cancel-'))
    const project = await realpath(sandbox.path)
    await writeFile(join(project, 'icon.png'), '')
    await writeFile(join(project, 'logo.png'), '')
    const expected = await lstat(project, { bigint: true })
    const controller = new AbortController()
    const reason = new Error('cancel ' + timing + ' enumeration')
    let queries = 0
    let closeId: number | undefined
    let closeCompleted = false

    // Koffi names each Node async resource after the native function. Cancel after dispatch, before its callback.
    const hook = createHook({
      init(id, type) {
        if (type === 'NtQueryDirectoryFile') {
          queries++
          if (timing === 'during' && queries === 1) queueMicrotask(() => controller.abort(reason))
        }
        if (type === 'CloseHandle') closeId = id
      },
      after(id) {
        if (id === closeId) closeCompleted = true
      }
    }).enable()
    try {
      const pending = readWindowsDirectory(project, expected, 2, controller.signal)
      if (timing === 'before') {
        await Promise.resolve()
        controller.abort(reason)
      }
      await expect(pending).rejects.toBe(reason)
      expect(queries).toBe(timing === 'before' ? 0 : 1)
      if (timing === 'during') expect(closeCompleted).toBe(true)
    } finally {
      hook.disable()
    }
  })
})
