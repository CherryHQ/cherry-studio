import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceIconQuery, WorkspaceIconSnapshot } from '@shared/ipc/schemas/workspaceIcon'
import { WORKSPACE_ICON_BATCH_SIZE } from '@shared/utils/workspaceIcon'

import { WorkspaceIconService, type WorkspaceIconSubscription } from '../WorkspaceIconService'

const host = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn(), off: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: host }))

const query = 'ai.agent.workspace.icon.query'
const forget = 'ai.agent.workspace.icon.forget'
const found: WorkspaceIconSnapshot = {
  workspaceId: 'w',
  status: 'found',
  revision: 1,
  thumbnail: 'data:image/webp;base64,AQ=='
}

describe('visible workspace icons', () => {
  let icons: WorkspaceIconService
  let notify: (payload: { workspaceId: string; revision: number }) => void
  let unsubscribe: (() => void)[]

  beforeEach(() => {
    vi.resetAllMocks()
    icons = new WorkspaceIconService()
    unsubscribe = []
    host.on.mockImplementation((_name, callback) => {
      notify = callback
      return host.off
    })
    host.request.mockImplementation(async (name, input) =>
      name === query
        ? input.items.map((item: WorkspaceIconQuery) => ({ ...found, workspaceId: item.workspaceId }))
        : undefined
    )
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const stop of unsubscribe) stop()
    await Promise.resolve()
  })

  function mount(id = 'w', flags: Omit<WorkspaceIconSubscription, 'workspaceId'> = {}) {
    const stop = icons.subscribe({ workspaceId: id, ...flags }, vi.fn())
    unsubscribe.push(stop)
    return stop
  }

  function pendingReply<T = WorkspaceIconSnapshot[]>() {
    const pending = Promise.withResolvers<T>()
    host.request.mockReturnValueOnce(pending.promise)
    return pending
  }

  const batches = (): WorkspaceIconQuery[][] =>
    host.request.mock.calls.filter(([name]) => name === query).map(([, input]) => input.items)
  const workspaceIds = (items: WorkspaceIconQuery[]) => items.map((item) => item.workspaceId).sort()
  const focus = () => window.dispatchEvent(new Event('focus'))

  it('bounds batches, requests each visible ID once and releases only the last subscriber', async () => {
    const ids = Array.from({ length: WORKSPACE_ICON_BATCH_SIZE }, (_, i) => String(i))
    for (const id of ids) mount(id)
    const stop = mount()
    const editor = mount('w', { includeSource: true, current: true })
    await vi.waitFor(() => expect(icons.get('w')).toEqual(found))
    const requests = batches()
    expect(requests).toHaveLength(2)
    for (const batch of requests) expect(batch.length).toBeLessThanOrEqual(WORKSPACE_ICON_BATCH_SIZE)
    expect(workspaceIds(requests.flat())).toEqual(['w', ...ids].sort())
    expect(requests[0]).toContainEqual(expect.objectContaining({ workspaceId: 'w', current: true }))

    stop()
    await Promise.resolve()
    expect(host.request).not.toHaveBeenCalledWith(forget, expect.anything())
    editor()
    await Promise.resolve()
    expect(host.request).toHaveBeenCalledWith(forget, { workspaceIds: ['w'] })
    expect(icons.get('w')).toBeUndefined()
    expect(host.off).not.toHaveBeenCalled()
  })

  it('shares in-flight and cached results, requests the source for an editor and drops it on close', async () => {
    const initial = pendingReply()
    mount()
    await Promise.resolve()
    mount()
    await Promise.resolve()
    expect(batches()).toHaveLength(1)
    initial.resolve([found])
    await vi.waitFor(() => expect(icons.get('w')).toEqual(found))
    mount()
    await Promise.resolve()
    expect(batches()).toHaveLength(1)

    mount('w', { current: true })
    await Promise.resolve()
    host.request.mockResolvedValueOnce([{ ...found, source: 'build/icon.png' }])
    const close = mount('w', { includeSource: true })
    await vi.waitFor(() => expect(icons.get('w')?.source).toBe('build/icon.png'))
    expect(batches().slice(1)).toMatchObject([
      [{ workspaceId: 'w', current: true, includeSource: false }],
      [{ workspaceId: 'w', current: true, includeSource: true }]
    ])
    close()
    expect(icons.get('w')?.source).toBeUndefined()
    focus()
    await Promise.resolve()
    expect(batches().at(-1)).toMatchObject([{ workspaceId: 'w', includeSource: false }])
  })

  it('hides the old thumbnail across views while switching to a project file and ignores a late focus check', async () => {
    mount()
    await vi.waitFor(() => expect(icons.get('w')).toEqual(found))
    const stale = pendingReply()
    focus()
    await Promise.resolve()
    const icon = 'project:build/icon.png'
    const updated = { ...found, thumbnail: 'data:image/webp;base64,Ag==' }
    host.request.mockResolvedValueOnce([updated])
    mount('w', { icon })
    expect(icons.get('w', icon)).toBeUndefined()
    await vi.waitFor(() => expect(icons.get('w', icon)).toEqual(updated))

    stale.resolve([found])
    await stale.promise
    await Promise.resolve()
    expect(icons.get('w', icon)).toEqual(updated)
    expect(icons.get('w')).toBeUndefined()
  })

  it.each([
    ['project:new.png', 'project:old.png'],
    ['project:new.png', null],
    [null, 'project:old.png']
  ])('keeps the saved %s visible when a stale editor asks for %s', async (icon, staleIcon) => {
    mount('w', { icon })
    await vi.waitFor(() => expect(icons.get('w', icon)).toEqual(found))
    const latest = { ...found, source: 'new.png', pinned: icon ? true : undefined }
    host.request.mockResolvedValueOnce([latest])
    const close = mount('w', { icon: staleIcon, current: true, includeSource: true })
    expect(icons.get('w', icon)).toEqual(found)
    await vi.waitFor(() => expect(icons.get('w', icon)).toEqual(latest))
    expect(icons.get('w', staleIcon)).toBeUndefined()
    close()
    expect(icons.get('w', icon)?.thumbnail).toBe(found.thumbnail)
  })

  it('ignores late replies, unrelated IDs and duplicate or unsubscribed invalidations', async () => {
    const old = pendingReply()
    const stop = mount()
    await Promise.resolve()
    const next: WorkspaceIconSnapshot = { workspaceId: 'w', revision: 2, status: 'ambiguous' }
    host.request.mockResolvedValueOnce([next])
    notify({ workspaceId: 'other', revision: 1 })
    notify(next)
    await vi.waitFor(() => expect(icons.get('w')).toEqual(next))
    old.resolve([found])
    notify(next)
    await old.promise
    await Promise.resolve()
    expect(icons.get('w')).toEqual(next)
    stop()
    notify({ workspaceId: 'w', revision: 3 })
    await Promise.resolve()
    expect(workspaceIds(batches().flat())).toEqual(['w', 'w'])
    expect(host.off).toHaveBeenCalledOnce()
  })

  it('keeps a manual refresh in flight when focus rechecks other icons', async () => {
    const missing = { workspaceId: 'w', status: 'missing', revision: 1 } as const
    host.request.mockResolvedValueOnce([missing, { ...missing, workspaceId: 'other' }])
    mount('w', { includeSource: true })
    mount('other')
    await vi.waitFor(() => expect(icons.get('w')).toEqual(missing))

    const pending = pendingReply<WorkspaceIconSnapshot>()
    const refresh = icons.refresh('w')
    focus()
    await vi.waitFor(() => expect(icons.get('other')?.status).toBe('found'))

    const failure = { ...missing, status: 'unavailable' } as const
    pending.resolve(failure)
    await refresh
    expect(icons.get('w')).toEqual(failure)

    focus()
    await vi.waitFor(() => expect(icons.get('w')).toEqual(found))
  })

  it('refreshes immediately and ignores late results after the last unmount', async () => {
    const stop = mount()
    await vi.waitFor(() => expect(icons.get('w')).toEqual(found))
    const pending = pendingReply<WorkspaceIconSnapshot>()
    const refresh = icons.refresh('w')
    expect(host.request).toHaveBeenLastCalledWith('ai.agent.workspace.icon.refresh', { workspaceId: 'w' })
    stop()
    pending.resolve({ ...found, revision: 3 })
    await refresh
    expect(icons.get('w')).toBeUndefined()
  })

  it('withdraws subscriptions when hidden and reconciles both visible IDs once on return', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const setHidden = (value: boolean) => {
      hidden.mockReturnValue(value)
      document.dispatchEvent(new Event('visibilitychange'))
    }
    mount()
    await vi.waitFor(() => expect(icons.get('w')).toEqual(found))
    host.request.mockClear()
    setHidden(true)
    notify({ workspaceId: 'w', revision: 2 })
    mount('new')
    focus()
    await Promise.resolve()
    expect(host.request).toHaveBeenCalledExactlyOnceWith(forget, { workspaceIds: ['w'] })
    expect(icons.get('w')).toBeUndefined()

    setHidden(false)
    await vi.waitFor(() => expect(icons.get('w')).toEqual(found))
    expect(batches().map(workspaceIds)).toEqual([['new', 'w']])
  })

  it('drops the thumbnail after transport failure and retries on a new visible subscription', async () => {
    mount()
    await vi.waitFor(() => expect(icons.get('w')).toEqual(found))
    host.request.mockRejectedValueOnce(new Error('offline'))
    notify({ workspaceId: 'w', revision: 2 })
    await vi.waitFor(() => expect(icons.get('w')?.status).toBe('unavailable'))
    expect(icons.get('w')?.thumbnail).toBeUndefined()
    host.request.mockResolvedValueOnce([{ ...found, revision: 2 }])
    mount()
    await vi.waitFor(() => expect(icons.get('w')).toEqual({ ...found, revision: 2 }))
  })
})
