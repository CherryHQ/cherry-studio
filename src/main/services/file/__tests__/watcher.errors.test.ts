import type { EventEmitter } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NativeWatcher } from '../nativeWatcher'
import type { WatcherMessage } from '../watcherProtocol'

const mocks = vi.hoisted(() => ({
  watchers: [] as Array<EventEmitter & { close: () => Promise<void>; polling: boolean }>
}))

vi.mock('chokidar', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    watch: (_root: string, options: { usePolling: boolean }) => {
      const watcher = Object.assign(new EventEmitter(), {
        close: () => Promise.resolve(),
        polling: options.usePolling
      })
      mocks.watchers.push(watcher)
      return watcher
    }
  }
})

const originalPlatform = process.platform
let watcher: NativeWatcher
let events: WatcherMessage[]

beforeEach(() => {
  mocks.watchers.length = 0
  events = []
  watcher = new NativeWatcher({ root: '/notes', options: {} }, (event) => events.push(event))
})

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform })
  await watcher.close()
})

function fail(code: string): void {
  mocks.watchers.at(-1)?.emit('error', Object.assign(new Error(`${code}: watch failed`), { code }))
}

// Catches loss of observation after recoverable native errors and false recovery after polling fails.
describe('native watcher error recovery', () => {
  it.each(['EPERM', 'EBUSY', 'EMFILE'])('restores event delivery through polling after Windows %s', (code) => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    fail(code)
    const polling = mocks.watchers.find((candidate) => candidate.polling)
    polling?.emit('ready')
    polling?.emit('add', '/notes/restored.txt')
    expect(events).toContainEqual({ kind: 'ready' })
    expect(events).toContainEqual({ kind: 'add', path: '/notes/restored.txt' })
    expect(events.some((event) => event.kind === 'error')).toBe(false)
  })

  it('reports permissions failure on non-Windows platforms', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    fail('EPERM')
    expect(events).toContainEqual({ kind: 'error', message: 'EPERM: watch failed' })
  })

  it('reports lost coverage when the polling watcher also fails', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    fail('EPERM')
    fail('EPERM')
    expect(events).toContainEqual({ kind: 'error', message: 'EPERM: watch failed' })
  })

  it('waits for the retired native watcher as well as its polling replacement', async () => {
    const nativeClose = Promise.withResolvers<void>()
    mocks.watchers[0].close = () => nativeClose.promise
    fail('EMFILE')
    let completed = false
    const closing = watcher.close().then(() => {
      completed = true
    })
    await Promise.resolve()
    expect(completed).toBe(false)
    nativeClose.resolve()
    await closing
    expect(completed).toBe(true)
  })

  it('surfaces the Error message in fatal events', () => {
    mocks.watchers[0].emit('error', new Error('watcher failed'))

    expect(events).toEqual([{ kind: 'error', message: 'watcher failed' }])
  })

  it('normalizes non-Error failures for fatal events without throwing', () => {
    mocks.watchers[0].emit('error', 'watcher unavailable')
    mocks.watchers[0].emit('error', null)
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    mocks.watchers[0].emit('error', revoked.proxy)

    expect(events).toEqual([
      { kind: 'error', message: 'watcher unavailable' },
      { kind: 'error', message: 'null' },
      { kind: 'error', message: 'File watcher failed' }
    ])
  })

  it.each([{ code: 'EMFILE' }, { message: 'EMFILE: too many open files' }])(
    'uses non-Error diagnostics %s to recover with polling before emitting a fatal event',
    (error) => {
      mocks.watchers[0].emit('error', error)

      expect(events.some((event) => event.kind === 'error')).toBe(false)
      const polling = mocks.watchers.find((candidate) => candidate.polling)
      polling?.emit('change', '/notes/file.md')
      expect(events).toContainEqual({ kind: 'change', path: '/notes/file.md' })
    }
  )
})
