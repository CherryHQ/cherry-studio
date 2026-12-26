import { expect, it, vi } from 'vitest'

import type { SurfaceProvider, SurfaceSnapshot } from '@cherrystudio/plugin-sdk/server'

import { SurfacePublication } from '../SurfacePublication'

const scope = { sessionId: 's', workspacePath: '/repo', locale: 'en-us' }
const windowA = { windowId: 'a', instance: 'one' }
const windowB = { windowId: 'b', instance: 'two' }
const signal = new AbortController().signal

function snapshot(...ids: number[]): SurfaceSnapshot {
  return {
    badge: { label: String(ids.length), tone: 'error' },
    summary: {
      elements: ids.map((n) => ({
        id: 'row-' + n,
        type: 'Button',
        props: { label: 'Open ' + n, actionRef: 'pr-' + n }
      }))
    },
    actions: ids.map((n) => ({ ref: 'pr-' + n, route: 'detail', target: { repo: 'demo', number: n } }))
  }
}

function fixture() {
  let identity = 'alice'
  const read = vi.fn<SurfaceProvider['read']>(async () => snapshot(42, 13))
  const provider: SurfaceProvider = {
    declaration: {
      badge: { id: 'count', label: 'Checks' },
      summary: { id: 'list', label: 'Summary' },
      routes: [{ id: 'detail', label: 'Details' }]
    },
    identity: async () => identity,
    read
  }
  const publication = new SurfacePublication(provider)
  return {
    provider,
    publication,
    read,
    account: (name: string) => {
      identity = name
    }
  }
}

it('binds one revision to the actual window and instance and never addresses a row by its position', async () => {
  const { publication, read } = fixture()
  const first = await publication.read(windowA, scope, signal)
  expect(first).toMatchObject({ badge: { label: '2' }, summary: snapshot(42, 13).summary, refs: ['pr-42', 'pr-13'] })
  expect(first).not.toHaveProperty('actions')
  await expect(publication.resolve({ ...windowA, windowId: 'b' }, first.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(
    publication.resolve({ ...windowA, instance: 'other' }, first.revision, 'pr-42', signal)
  ).rejects.toThrow()
  read.mockResolvedValueOnce(snapshot(13, 42))
  const next = await publication.read(windowA, scope, signal)
  await expect(publication.resolve(windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(publication.resolve(windowA, next.revision, 'pr-42', signal)).resolves.toMatchObject({
    target: { number: 42 }
  })
  await expect(publication.resolve(windowA, next.revision, 'copy', signal)).rejects.toThrow()
  await expect(publication.read(windowA, { ...scope, sessionId: 'other' }, signal)).rejects.toThrow()
  publication.release(windowA)
  await expect(publication.resolve(windowA, next.revision, 'pr-42', signal)).rejects.toThrow()
})

it('refuses incomplete replacement groups and pauses actions while disconnected', async () => {
  const { provider, publication, read } = fixture()
  expect(
    () =>
      new SurfacePublication({
        ...provider,
        declaration: {
          ...provider.declaration,
          routes: [
            { id: 'detail', label: 'A' },
            { id: 'detail', label: 'B' }
          ]
        }
      })
  ).toThrow()
  const first = await publication.read(windowA, scope, signal)
  read.mockResolvedValueOnce({ ...snapshot(1), actions: [{ ref: 'pr-1', route: 'unknown', target: {} }] })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow()
  await expect(publication.resolve(windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  read.mockResolvedValueOnce(snapshot(1))
  const next = await publication.read(windowA, scope, signal)
  expect(next.badge?.label).toBe('1')
  await expect(publication.resolve(windowA, next.revision, 'pr-1', signal)).resolves.toMatchObject({
    target: { number: 1 }
  })
})

it('drops late reads and clicks after an account switch, including other windows', async () => {
  const { publication, read, account } = fixture()
  const first = await publication.read(windowA, scope, signal)
  const slow = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce(() => slow.promise)
  const pending = publication.read(windowA, scope, signal)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  account('bob')
  const current = await publication.read(windowB, scope, signal)
  slow.resolve(snapshot(9))
  await expect(pending).rejects.toThrow()
  await expect(publication.resolve(windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(publication.resolve(windowB, current.revision, 'pr-42', signal)).resolves.toMatchObject({
    target: { number: 42 }
  })
  publication.dispose()
  await expect(publication.resolve(windowB, current.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(publication.read(windowB, scope, signal)).rejects.toThrow()
})

it('cancels in-flight reads on release and rejects mixed or malformed action documents', async () => {
  const { publication, read } = fixture()
  const entered = Promise.withResolvers<AbortSignal>()
  const late = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce((_scope, signal) => {
    entered.resolve(signal)
    return late.promise
  })
  const loading = publication.read(windowA, scope, signal)
  const attempt = await entered.promise
  publication.releaseWindow(windowA.windowId)
  expect(attempt.aborted).toBe(true)
  late.resolve(snapshot(42))
  await expect(loading).rejects.toThrow()
  read.mockResolvedValueOnce({
    summary: { elements: [{ id: 'send', type: 'Button', props: { label: 'Send', message: 'hello' } }] },
    actions: []
  })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow(/chat message/)
  read.mockResolvedValueOnce({ ...snapshot(42), actions: [...snapshot(42).actions, ...snapshot(42).actions] })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow(/Invalid surface action/)
  read.mockResolvedValueOnce({
    ...snapshot(42),
    summary: { elements: [{ id: 'list', type: 'List', props: {}, children: ['missing'] }] }
  })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow(/Invalid summary/)
})
