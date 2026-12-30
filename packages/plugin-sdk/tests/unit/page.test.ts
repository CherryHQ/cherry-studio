import { oc } from '@orpc/contract'
import { afterEach, expect, it, vi } from 'vitest'

import { PageError, readPage } from '../../src/page'

afterEach(() => vi.unstubAllGlobals())

it('recovers invalidations missed during a read without replaying a revision on reconnect', async () => {
  const close = vi.fn()
  let push: (revision: number) => void
  vi.stubGlobal(
    'EventSource',
    class {
      onmessage?: (msg: { data: string }) => void
      close = close
      constructor(path: string) {
        expect(path).toBe('/changes')
        push = (value) => this.onmessage?.({ data: String(value) })
      }
    }
  )
  vi.stubGlobal('fetch', async () => Response.json({ modelId: 'first', data: [], cacheVersion: 3 }))
  const refresh = vi.fn()
  const page = await readPage()
  const unsubscribe = page.onInvalidate(refresh)
  const toolbar = vi.fn()
  const unmountToolbar = page.onInvalidate(toolbar)
  for (const revision of [3, 4, 4, 1, 6]) push!(revision)
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(toolbar).toHaveBeenCalledTimes(2)
  unmountToolbar()
  expect(close).not.toHaveBeenCalled()
  push!(7)
  expect(toolbar).toHaveBeenCalledTimes(2)
  expect(refresh).toHaveBeenCalledTimes(3)
  unsubscribe()
  expect(close).toHaveBeenCalledOnce()
})

it('suspends the revision stream when hidden and ignores late messages from retired streams', async () => {
  const document = Object.assign(new EventTarget(), { hidden: true })
  const window = new EventTarget()
  const streams: Array<{ close: ReturnType<typeof vi.fn>; onmessage?: (message: { data: string }) => void }> = []
  vi.stubGlobal('document', document)
  vi.stubGlobal('window', window)
  vi.stubGlobal(
    'EventSource',
    class {
      close = vi.fn()
      constructor() {
        streams.push(this)
      }
    }
  )
  vi.stubGlobal('fetch', async () => Response.json({ modelId: 'model', data: [], cacheVersion: 0 }))
  const notify = vi.fn()
  const page = await readPage()
  const off = page.onInvalidate(notify)
  expect(streams).toHaveLength(0)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  streams[0].onmessage?.({ data: '1' })
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  expect(streams[0].close).toHaveBeenCalledOnce()
  window.dispatchEvent(new Event('online'))
  expect(streams).toHaveLength(1)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  streams[0].onmessage?.({ data: '3' })
  streams[1].onmessage?.({ data: '2' })
  expect(notify).toHaveBeenCalledTimes(2)
  off()
  window.dispatchEvent(new Event('online'))
  expect(streams[1].close).toHaveBeenCalledOnce()
  expect(streams).toHaveLength(2)
})

it('keeps RPC calls on the model that rendered them, even after another read', async () => {
  const rpc = { items: { list: oc, update: oc } }
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ modelId: 'first', data: [] }))
    .mockResolvedValueOnce(Response.json({ modelId: 'next', data: ['new'] }))
    .mockResolvedValueOnce(Response.json(['old']))
    .mockResolvedValueOnce(Response.json({ status: 'done', data: { saved: true } }, { status: 202 }))
  vi.stubGlobal('fetch', request)
  const old = (await readPage()).client<typeof rpc>((method) => method === 'items.list')
  const current = (await readPage()).client<typeof rpc>((method) => method === 'items.list')
  const { signal } = new AbortController()
  await expect(old.items.list({}, { signal })).resolves.toEqual(['old'])
  await expect(current.items.update({ id: 42 })).resolves.toEqual({ saved: true })
  const [read, write] = request.mock.calls.slice(2)
  expect(read[0]).toBe('/model')
  expect(read[1].signal).toBe(signal)
  expect(JSON.parse(read[1].body)).toEqual({ modelId: 'first', intent: { method: 'items.list', input: {} } })
  expect(write[0]).toBe('/intent')
  expect(JSON.parse(write[1].body)).toEqual({ modelId: 'next', intent: { method: 'items.update', input: { id: 42 } } })
})

it.each([
  ['cancelled', 'cancelled'],
  ['error', 'failed'],
  ['denied', 'rejected']
])('does not report a %s command as successful', async (status, reason) => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ modelId: 'model' }))
      .mockResolvedValueOnce(
        status === 'denied' ? new Response(null, { status: 403 }) : Response.json({ status }, { status: 202 })
      )
  )
  const page = await readPage()
  await expect(page.propose({ action: 1 })).rejects.toEqual(new PageError(reason as PageError['reason']))
})
