import type * as fsPromises from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import * as watcherModule from '../../watcher'
import { createObservedDirectoryTree as createDirectoryTree } from './treeTestUtils'

const mockReaddir = vi.hoisted(() => vi.fn())
const mockLstat = vi.hoisted(() => vi.fn())

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>()
  return {
    ...actual,
    readdir: (...args: Parameters<typeof actual.readdir>) => mockReaddir(...args),
    lstat: (...args: Parameters<typeof actual.lstat>) => mockLstat(...args)
  }
})

function makeDirent(name: string, kind: 'file' | 'directory') {
  return {
    name,
    isDirectory: () => kind === 'directory',
    isFile: () => kind === 'file',
    isSymbolicLink: () => false
  }
}

describe('createDirectoryTree Windows UNC shallow paths', () => {
  afterEach(() => {
    mockReaddir.mockReset()
    mockLstat.mockReset()
    vi.restoreAllMocks()
  })

  it('preserves UNC prefix when enumerating children under \\\\server\\share\\project', async () => {
    mockLstat.mockResolvedValue({ isSymbolicLink: () => false })
    mockReaddir.mockResolvedValue([makeDirent('readme.md', 'file'), makeDirent('src', 'directory')])

    const builder = await createDirectoryTree('\\\\server\\share\\project', {
      respectGitignore: false,
      watch: false
    })
    try {
      expect(builder.root.path).toBe('//server/share/project')
      expect(builder.root.hasChild('readme.md')).toBe(true)
      expect(builder.root.hasChild('src')).toBe(true)
      expect(builder.getNode('//server/share/project/readme.md')).not.toBeNull()
      expect(builder.getNode('//server/share/project/src')).not.toBeNull()
    } finally {
      await builder.disposeAsync()
    }
  })

  it('treats normalized UNC share root \\\\server\\share as a filesystem root and degrades to static without watching', async () => {
    mockLstat.mockResolvedValue({ isSymbolicLink: () => false })
    mockReaddir.mockResolvedValue([makeDirent('project', 'directory')])
    const watcherSpy = vi.spyOn(watcherModule, 'createDirectoryWatcher')

    const builder = await createDirectoryTree('\\\\server\\share', {
      respectGitignore: false
    })
    try {
      expect(builder.root.path).toBe('//server/share')
      expect(builder.root.hasChild('project')).toBe(true)
      expect(builder.coverage).toBe('static')
      expect(watcherSpy).not.toHaveBeenCalled()
    } finally {
      watcherSpy.mockRestore()
      await builder.disposeAsync()
    }
  })
})
