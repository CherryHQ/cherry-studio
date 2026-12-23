import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as watcherModule from '../../watcher'
import type { WatcherEvent, WatcherListener } from '../../watcher'
import type * as searchModule from '../search'
import { createObservedDirectoryTree as createDirectoryTree } from './treeTestUtils'

const scan = vi.hoisted(() => vi.fn<() => Promise<{ paths: string[]; truncated: boolean }>>())
vi.mock('../search', async (importOriginal) => {
  const actual = await importOriginal<typeof searchModule>()
  return { ...actual, listDirectoryWithMeta: scan }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createDirectoryTree scan-first initialization and watch gate', () => {
  let root: string
  let pauseClose: boolean
  const watchers: Array<{
    ready: boolean
    closing: boolean
    closed: boolean
    listeners: Set<WatcherListener>
    emit: (event: WatcherEvent) => void
    release: () => void
    cleanup: () => Promise<void>
  }> = []

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'cherry-tree-init-'))
    pauseClose = false
    watchers.length = 0
    scan.mockReset().mockResolvedValue({ paths: [], truncated: false })
    const createWatcher = watcherModule.createDirectoryWatcher
    vi.spyOn(watcherModule, 'createDirectoryWatcher').mockImplementation((...args) => {
      const watcher = createWatcher(...args)
      const close = watcher.close.bind(watcher)
      const subscribe = watcher.onEvent.bind(watcher)
      const gate = deferred<void>()
      const listeners = new Set<WatcherListener>()
      const control = {
        ready: false,
        closing: false,
        closed: false,
        listeners,
        emit: (event: WatcherEvent) => {
          for (const listener of listeners) listener(event)
        },
        release: () => gate.resolve(),
        cleanup: close
      }
      watchers.push(control)
      vi.spyOn(watcher, 'onEvent').mockImplementation((listener) => {
        listeners.add(listener)
        const unsubscribe = subscribe((event) => {
          if (event.kind === 'ready') control.ready = true
          listener(event)
        })
        return () => {
          listeners.delete(listener)
          unsubscribe()
        }
      })
      vi.spyOn(watcher, 'close').mockImplementation(async () => {
        control.closing = true
        if (pauseClose) await gate.promise
        await close()
        control.closed = true
      })
      return watcher
    })
  })

  afterEach(async () => {
    for (const watcher of watchers) watcher.release()
    await Promise.all(watchers.map((watcher) => watcher.cleanup()))
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('does not attach any watcher when the initial subtree scan fails across retries', async () => {
    const failure = new Error('scanner unavailable')
    scan.mockRejectedValue(failure)
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(createDirectoryTree(root, { respectGitignore: false, maxDepth: 2 })).rejects.toBe(failure)
      expect(watchers).toHaveLength(0)
    }
  })

  it('degrades to static snapshot and closes the watcher when watcher startup fails after scan', async () => {
    const notePath = path.join(root, 'note.md')
    await writeFile(notePath, 'hello')
    scan.mockResolvedValueOnce({ paths: [notePath], truncated: false })
    pauseClose = true

    const failure = new Error('EMFILE: watcher startup failed')
    const creating = createDirectoryTree(root, { respectGitignore: false, maxDepth: 2 })
    await vi.waitFor(() => expect(watchers[0]).toBeDefined(), { timeout: 4000 })
    watchers[0].emit({ kind: 'error', error: failure })
    await vi.waitFor(() => expect(watchers[0].closing).toBe(true))
    watchers[0].release()

    const builder = await creating
    try {
      expect(builder.coverage).toBe('degraded')
      expect(builder.root.hasChild('note.md')).toBe(true)
      expect(watchers[0].closed).toBe(true)
      expect(watchers[0].listeners.size).toBe(0)
    } finally {
      await builder.disposeAsync()
    }
  })

  it('degrades without attaching a watcher when recursive scan reports truncated=true', async () => {
    const notePath = path.join(root, 'partial.md')
    await writeFile(notePath, 'partial')
    scan.mockResolvedValueOnce({ paths: [notePath], truncated: true })

    const builder = await createDirectoryTree(root, { respectGitignore: false, maxDepth: 2 })
    try {
      expect(builder.truncated).toBe(true)
      expect(builder.coverage).toBe('degraded')
      expect(builder.root.hasChild('partial.md')).toBe(true)
      expect(watchers).toHaveLength(0)
    } finally {
      await builder.disposeAsync()
    }
  })

  it('reconciles recursive trees after watcher readiness so files created in the scan-to-watch window are not missed', async () => {
    const initialPath = path.join(root, 'initial.md')
    const racedPath = path.join(root, 'raced.md')
    await writeFile(initialPath, 'initial')

    scan.mockResolvedValueOnce({ paths: [initialPath], truncated: false }).mockImplementationOnce(async () => {
      await writeFile(racedPath, 'raced')
      return { paths: [initialPath, racedPath], truncated: false }
    })

    const builder = await createDirectoryTree(root, { respectGitignore: false, maxDepth: 2 })
    try {
      expect(builder.coverage).toBe('live')
      expect(builder.root.hasChild('initial.md')).toBe(true)
      expect(builder.root.hasChild('raced.md')).toBe(true)
      expect(scan).toHaveBeenCalledTimes(2)
    } finally {
      await builder.disposeAsync()
    }
  })

  it('skips ripgrep entirely on the default shallow (maxDepth=1) fast path', async () => {
    await writeFile(path.join(root, 'shallow.md'), 'fast')
    const builder = await createDirectoryTree(root, { respectGitignore: false })
    try {
      expect(scan).not.toHaveBeenCalled()
      expect(builder.root.hasChild('shallow.md')).toBe(true)
      expect(builder.coverage).toBe('live')
    } finally {
      await builder.disposeAsync()
    }
  })
})
