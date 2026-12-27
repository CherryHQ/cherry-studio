import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import type { IconDiscovery, resolveWorkspaceIcon } from '../resolveWorkspaceIcon'
import { ICON_LIMITS, IncompleteDiscovery } from '../types'
import type { CachedIcon, WorkspaceIconCache } from '../WorkspaceIconCache'
import { WorkspaceIconCoordinator } from '../WorkspaceIconCoordinator'

const home = AbsoluteFilePathSchema.parse('/example/project')
const id = 'ws'
const item = { workspaceId: id, includeSource: true }
const initial = {
  id,
  path: home,
  name: 'Example',
  icon: null,
  type: AGENT_WORKSPACE_TYPE.USER,
  orderKey: 'a',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01'
} satisfies AgentWorkspaceEntity
const winner = { status: 'found', path: 'app/icon.webp', fingerprint: 'one', thumbnail: Buffer.from('local') } as const
const host = vi.hoisted(() => ({
  lookup: vi.fn<(id: string) => AgentWorkspaceEntity>(),
  access: vi.fn((window: string | null) =>
    window === 'main' || window === 'route' ? 'editor' : window === 'selection' || window === 'tasks' ? 'viewer' : null
  ),
  inspect: vi.fn(),
  discover: vi.fn<typeof resolveWorkspaceIcon>(),
  fingerprint: vi.fn(),
  hasLoaded: vi.fn(),
  peek: vi.fn(),
  get: vi.fn(),
  retire: vi.fn(),
  put: vi.fn<WorkspaceIconCache['put']>(),
  remove: vi.fn()
}))
vi.mock('@data/services/AgentWorkspaceService', () => ({ agentWorkspaceService: { getById: host.lookup } }))
vi.mock('../workspaceIconAccess', () => ({
  watchWorkspaceIconDocument: () => () => {},
  workspaceIconAccess: host.access
}))
vi.mock('../iconFiles', () => ({ inspectIconRoot: host.inspect, iconFiles: () => ({ fingerprint: host.fingerprint }) }))
vi.mock('../resolveWorkspaceIcon', () => ({ resolveWorkspaceIcon: host.discover }))
vi.mock('../WorkspaceIconCache', () => ({
  WorkspaceIconCache: class {
    hasLoaded = host.hasLoaded
    peek = host.peek
    get = host.get
    deferRetry = vi.fn()
    retire = host.retire
    put = host.put
    remove = host.remove
  }
}))

describe('WorkspaceIconCoordinator', () => {
  const notify = vi.mocked(application.get('IpcApiService').send)
  let icons: WorkspaceIconCoordinator
  let row: AgentWorkspaceEntity
  let saved: CachedIcon | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    icons = new WorkspaceIconCoordinator()
    row = { ...initial }
    saved = undefined
    host.lookup.mockImplementation(() => row)
    host.inspect.mockResolvedValue({ path: home, identity: 'device:file:born' })
    host.discover.mockResolvedValue(winner)
    host.fingerprint.mockResolvedValue(winner.fingerprint)
    host.hasLoaded.mockImplementation((_id, identity) => saved?.identity === identity)
    host.peek.mockImplementation((_id, identity) => (saved?.identity === identity ? saved : undefined))
    host.get.mockImplementation(async (_id, identity) => (saved?.identity === identity ? saved : undefined))
    host.put.mockImplementation(async (_id, entry, { isCurrent, verify }) => {
      if (isCurrent() && (await verify())) saved = entry
    })
    host.remove.mockImplementation(async () => {
      saved = undefined
    })
  })
  afterEach(() => {
    icons.dispose()
    vi.useRealTimers()
  })

  async function read(window = 'main') {
    const [snapshot] = await icons.query(window, [item])
    return snapshot
  }

  const pick = async () => (await icons.selectFolder('main', async () => home))!.selectionId!

  async function loadWinner() {
    await read()
    await vi.waitFor(() => expect(saved?.status).toBe('found'))
  }

  function pauseDiscovery() {
    const gate = Promise.withResolvers<IconDiscovery>()
    host.discover.mockReturnValueOnce(gate.promise)
    return gate
  }

  it('scopes pinning and preview to the editor that picked the folder', async () => {
    const selectionId = await pick()
    const target = { selectionId, icon: 'project:build/icon.png' }
    expect(await icons.canPin('route', target)).toBe(false)
    expect((await icons.preview('route', { selectionId, requestId: 'other' })).status).toBe('unavailable')
    expect(host.inspect).not.toHaveBeenCalled()
    expect(await icons.canPin('main', target)).toBe(true)
    expect((await icons.preview('main', { selectionId, requestId: 'current' })).source).toBe(winner.path)
    expect(host.lookup).not.toHaveBeenCalled()
    expect(host.get).not.toHaveBeenCalled()
    expect(host.put).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it.each(['forget', 'disconnect', 'root', 'record'])('rejects a late pin check after %s', async (change) => {
    const selectionId = await pick()
    const gate = Promise.withResolvers<string>()
    host.fingerprint.mockReturnValueOnce(gate.promise)
    const target = change === 'forget' ? { selectionId } : { workspaceId: id }
    const pending = icons.canPin('main', { ...target, icon: 'project:build/icon.png' })
    await vi.waitFor(() => expect(host.fingerprint).toHaveBeenCalledOnce())
    if (change === 'forget') icons.forgetFolder('main', selectionId)
    if (change === 'disconnect') icons.disconnect('main')
    if (change === 'root') host.inspect.mockResolvedValueOnce({ path: home, identity: 'new' })
    if (change === 'record') row = { ...row, updatedAt: '2026-01-02' }
    gate.resolve('ok')
    expect(await pending).toBe(false)
  })

  it('keeps a cancelled selection but revokes the old grant after a new pick', async () => {
    const first = await pick()
    expect(await icons.selectFolder('main', async () => null)).toBeNull()
    expect((await icons.preview('main', { selectionId: first, requestId: 'first' })).source).toBe(winner.path)
    const second = await pick()
    expect((await icons.preview('main', { selectionId: first, requestId: 'first' })).status).toBe('unavailable')
    icons.forgetFolder('main', first)
    expect((await icons.preview('main', { selectionId: second, requestId: 'second' })).source).toBe(winner.path)
    icons.disconnect('main')
    expect((await icons.preview('main', { selectionId: second, requestId: 'second' })).status).toBe('unavailable')
  })

  it.each(['navigation', 'reselection'])('ignores a late native picker result after %s', async (change) => {
    const earlier = Promise.withResolvers<typeof home>()
    const pending = icons.selectFolder('main', () => earlier.promise)
    if (change === 'navigation') icons.disconnect('main')
    const current = change === 'reselection' ? await pick() : undefined
    earlier.resolve(AbsoluteFilePathSchema.parse('/example/other'))
    expect(await pending).toBeNull()
    if (current)
      expect((await icons.preview('main', { selectionId: current, requestId: 'current' })).source).toBe(winner.path)
  })

  it.each(['folder', 'workspace'])(
    'cancels only the current %s preview without releasing the chosen folder',
    async (target) => {
      const selectionId = await pick()
      const gate = pauseDiscovery()
      const pending =
        target === 'folder'
          ? icons.preview('main', { selectionId, requestId: 'current' })
          : icons.preview('main', { workspaceId: id, requestId: 'current' })
      await vi.waitFor(() => expect(host.discover).toHaveBeenCalledOnce())
      const signal = host.discover.mock.calls[0][1]
      icons.cancelPreview('route', 'current')
      icons.cancelPreview('main', 'stale')
      expect(signal.aborted).toBe(false)
      icons.cancelPreview('main', 'current')
      expect(signal.aborted).toBe(true)
      expect((await pending).thumbnail).toBeUndefined()
      gate.resolve(winner)
      expect((await icons.preview('main', { selectionId, requestId: 'next' })).source).toBe(winner.path)
    }
  )

  it.each(['lucide:folder', 'project:pinned.png'])('previews over %s without publishing', async (icon) => {
    row = { ...row, icon }
    const result = await icons.preview('main', { workspaceId: id, requestId: 'request' })
    expect(result.source).toBe(winner.path)
    expect(host.get).not.toHaveBeenCalled()
    expect(host.retire).not.toHaveBeenCalled()
    expect(host.put).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it.each(['superseded', 'disconnect', 'delete', 'record', 'root'])(
    'withholds a stale preview after %s',
    async (change) => {
      const gate = pauseDiscovery()
      const pending = icons.preview('main', { workspaceId: id, requestId: 'request' })
      await vi.waitFor(() => expect(host.discover).toHaveBeenCalledOnce())
      if (change === 'superseded')
        expect((await icons.preview('main', { workspaceId: id, requestId: 'next' })).source).toBe(winner.path)
      if (change === 'disconnect') icons.disconnect('main')
      if (change === 'delete') icons.revoke(id)
      if (change === 'record') row = { ...row, icon: 'lucide:folder' }
      if (change === 'root') host.inspect.mockResolvedValueOnce({ path: home, identity: 'different' })
      gate.resolve(winner)
      const result = await pending
      expect(result.thumbnail).toBeUndefined()
      expect(result.source).toBeUndefined()
      expect(host.put).not.toHaveBeenCalled()
    }
  )

  it('rejects unrelated windows and non-user projects before file access', async () => {
    expect((await read('popup')).status).toBe('unavailable')
    expect((await icons.query(null, [item]))[0].status).toBe('unavailable')
    for (const sender of [null, 'selection', 'tasks']) {
      expect((await icons.preview(sender, { workspaceId: id, requestId: 'request' })).status).toBe('unavailable')
      expect((await icons.refresh(sender, id)).status).toBe('unavailable')
      expect(await icons.canPin(sender, { workspaceId: id, icon: 'project:build/icon.png' })).toBe(false)
      icons.invalidate(sender, id)
    }
    expect(await icons.selectFolder('tasks', async () => home)).toEqual({ path: home })
    expect(host.remove).not.toHaveBeenCalled()
    expect(host.lookup).not.toHaveBeenCalled()
    host.lookup.mockImplementationOnce(() => {
      throw new Error('deleted')
    })
    expect((await read()).status).toBe('unavailable')
    row = { ...row, type: AGENT_WORKSPACE_TYPE.SYSTEM }
    expect((await read()).status).toBe('unavailable')
    expect((await icons.preview('main', { workspaceId: id, requestId: 'request' })).status).toBe('unavailable')
    expect((await icons.refresh('main', id)).status).toBe('unavailable')
    expect(host.inspect).not.toHaveBeenCalled()
    expect(host.get).not.toHaveBeenCalled()
  })

  it('skips file probes for fixed icons even when refreshed', async () => {
    for (const icon of ['lucide:folder', 'emoji:🎨', 'url:https://example.org/avatar.jpg', 'project:../unsafe.png']) {
      row = { ...row, icon }
      expect((await read()).status).toBe('fixed')
      expect((await icons.refresh('main', id)).status).toBe('fixed')
    }
    expect(host.inspect).not.toHaveBeenCalled()
    expect(host.discover).not.toHaveBeenCalled()
  })

  it('evicts a reselected image on save and leaves rediscovery to the next visible request', async () => {
    row = { ...row, icon: 'project:app/icon.webp' }
    await loadWinner()
    vi.clearAllMocks()
    icons.invalidate('main', id)
    expect(notify).toHaveBeenCalledWith(
      'main',
      'ai.agent.workspace.icon.changed',
      expect.objectContaining({ workspaceId: id })
    )
    expect(saved).toBeUndefined()
    expect(host.discover).not.toHaveBeenCalled()
    await loadWinner()
  })

  it('does not loop on an ineligible local root and only retries on demand', async () => {
    host.inspect.mockResolvedValueOnce(null)
    expect((await read()).status).toBe('scanning')
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce())
    expect((await read()).status).toBe('unavailable')
    expect(host.inspect).toHaveBeenCalledOnce()
    expect(host.get).not.toHaveBeenCalled()
    expect((await icons.refresh('main', id)).status).toBe('scanning')
    await vi.waitFor(() => expect(saved?.status).toBe('found'))
  })

  it('keeps automatic and locked results separate even when edits share a timestamp', async () => {
    host.discover.mockImplementation(async (_root, _signal, _used, selection) =>
      typeof selection === 'string' ? { ...winner, path: selection } : winner
    )
    for (const path of [undefined, 'one.png', 'two.png', undefined]) {
      row = { ...row, icon: path ? 'project:' + path : null }
      expect((await read()).thumbnail).toBeUndefined()
      await vi.waitFor(async () => expect((await read()).source).toBe(path ?? winner.path))
    }
  })

  it.each([winner, { status: 'missing' } as const])(
    'never restores a fresh $status entry after returning to automatic with no subscribers',
    async (previous) => {
      host.discover.mockResolvedValueOnce(previous)
      await read()
      await vi.waitFor(() => expect(saved?.status).toBe(previous.status))
      icons.disconnect('main')
      row = { ...row, icon: 'lucide:folder', updatedAt: '2026-01-02' }
      const replacement = { ...winner, path: 'new.webp', thumbnail: Buffer.from('new') }
      host.discover.mockResolvedValue(replacement)
      row = { ...row, icon: null, updatedAt: '2026-01-03' }
      await vi.waitFor(async () => expect((await read()).source).toBe(replacement.path))
    }
  )

  it.each([false, true])(
    'shares only thumbnails with viewers and ID updates with subscribers (pinned: %s)',
    async (pinned) => {
      if (pinned) row = { ...row, icon: 'project:' + winner.path }
      const gate = pauseDiscovery()
      await Promise.all([read(), read('route'), read('selection')])
      icons.forget('route', [id])
      gate.resolve(winner)
      await vi.waitFor(() => expect(saved?.status).toBe('found'))
      expect(notify.mock.calls.map((c) => c[0]).sort()).toEqual(['main', 'selection'])
      for (const [, event, body] of notify.mock.calls) {
        expect(event).toBe('ai.agent.workspace.icon.changed')
        expect(body).toEqual({ workspaceId: id, revision: expect.any(Number) })
      }
      const editor = await read()
      expect(editor.source).toBe(winner.path)
      expect(editor.pinned).toBe(pinned ? true : undefined)
      expect(editor.thumbnail).toBeTruthy()
      const [badge] = await icons.query('main', [{ workspaceId: id }])
      for (const snapshot of [badge, await read('selection'), await read('tasks')]) {
        expect(snapshot.thumbnail).toBe(editor.thumbnail)
        expect(snapshot.source).toBeUndefined()
        expect(snapshot.pinned).toBeUndefined()
      }
      expect((await read('popup')).thumbnail).toBeUndefined()
    }
  )

  it.each(['cold', 'hot'])('discards a %s hit if another directory replaces the project', async (phase) => {
    await loadWinner()
    const blocked = Promise.withResolvers<CachedIcon | undefined>()
    if (phase === 'cold') {
      icons.disconnect('main')
      host.get.mockClear().mockReturnValueOnce(blocked.promise)
      await read()
      await vi.waitFor(() => expect(host.get).toHaveBeenCalledOnce())
    }
    host.inspect.mockResolvedValue({ path: home, identity: 'replaced' })
    if (phase === 'cold') blocked.resolve(saved)
    else expect((await read()).thumbnail).toBeUndefined()
    await vi.waitFor(() => expect(saved).toBeUndefined())
    host.discover.mockResolvedValueOnce({ ...winner, path: 'new.png' })
    await vi.waitFor(async () => expect((await read()).source).toBe('new.png'))
  })

  it.each(['root', 'cache'])('reports timeouts while a pending %s check still owns the slot', async (step) => {
    vi.useFakeTimers()
    host.lookup.mockImplementation((id) => ({ ...row, id }))
    const blocked = Promise.withResolvers<undefined>()
    const target = step === 'root' ? host.inspect : host.get
    target.mockClear().mockReturnValueOnce(blocked.promise).mockReturnValueOnce(blocked.promise)
    const batch = [id, 'second', 'third'].map((workspaceId) => ({ workspaceId }))
    await icons.query('main', batch)
    await vi.advanceTimersByTimeAsync(ICON_LIMITS.deadlineMs)
    const stalled = await read()
    expect(stalled.status).toBe('incomplete')
    expect(stalled.thumbnail).toBeUndefined()
    expect(target).toHaveBeenCalledTimes(2)
    expect(host.discover).not.toHaveBeenCalled()
    icons.forget('main', ['third'])
    blocked.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(host.put).not.toHaveBeenCalled()
  })

  it('aborts hot lookups on unsubscribe and keeps blocked checks counted until the OS settles', async () => {
    host.lookup.mockImplementation((workspaceId) => ({ ...row, id: workspaceId }))
    const other = (workspaceId = 'other') => icons.query('route', [{ workspaceId }])
    await Promise.all([read(), other(), other('second')])
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(3))
    const blocked = Promise.withResolvers<undefined>()
    host.inspect.mockClear().mockReturnValueOnce(blocked.promise).mockReturnValueOnce(blocked.promise)
    const active = [read(), read(), other('second').then(([snapshot]) => snapshot)]
    icons.forget('main', [id])
    icons.forget('route', ['second'])
    const next = other()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(host.inspect).toHaveBeenCalledTimes(2)
    for (const [, signal] of host.inspect.mock.calls) expect(signal.aborted).toBe(true)
    for (const request of await Promise.all(active)) expect(request.status).toBe('unavailable')
    blocked.resolve(undefined)
    expect((await next)[0].status).toBe('found')
  })

  it('returns no bytes if checking a hot root stalls', async () => {
    await loadWinner()
    const blocked = Promise.withResolvers<undefined>()
    host.inspect.mockReturnValueOnce(blocked.promise)
    vi.useFakeTimers()
    const pending = read()
    await vi.advanceTimersByTimeAsync(ICON_LIMITS.deadlineMs)
    const snapshot = await pending
    expect(snapshot.status).toBe('incomplete')
    expect(snapshot.thumbnail).toBeUndefined()
    blocked.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect((await read()).status).toBe('found')
  })

  async function startBlockedScan() {
    const gate = pauseDiscovery()
    await read()
    await vi.waitFor(() => expect(host.discover).toHaveBeenCalledOnce())
    return gate
  }

  it('keeps subscribers informed when a workspace is renamed during discovery', async () => {
    const gate = await startBlockedScan()
    row = { ...row, name: 'New title', updatedAt: '2026-01-02' }
    host.discover.mockResolvedValueOnce({ ...winner, path: 'new.png' })
    await read('route')
    gate.resolve(winner)
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2))
    expect((await read('route')).source).toBe('new.png')
  })

  it.each(['delete', 'manual', 'lock', 'reset', 'recreate', 'directory replacement', 'refresh', 'unsubscribe'])(
    'discards a late decoder after %s',
    async (change) => {
      const gate = await startBlockedScan()
      if (change === 'delete') icons.revoke(id)
      if (change === 'lock') row = { ...row, icon: 'project:new.webp' }
      if (change === 'manual') row = { ...row, icon: 'lucide:folder' }
      if (change === 'recreate') row = { ...row, createdAt: '2026-01-02' }
      if (change === 'directory replacement') host.inspect.mockResolvedValue({ path: home, identity: 'replaced' })
      if (change === 'unsubscribe') icons.forget('main', [id])
      if (change === 'reset') {
        row = { ...row, icon: 'lucide:folder', updatedAt: '2026-02-02' }
        row = { ...row, icon: null, updatedAt: '2026-02-03' }
      }
      if (change === 'refresh') {
        host.discover.mockResolvedValueOnce({ status: 'missing' })
        await icons.refresh('main', id)
        await vi.waitFor(() => expect(saved?.status).toBe('missing'))
      }
      gate.resolve(winner)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(saved?.status).toBe(change === 'refresh' ? 'missing' : undefined)
      if (change === 'reset') await loadWinner()
    }
  )

  it.each(['queued', 'running', 'shared'])(
    'requires a live subscriber after a selection rebind (%s)',
    async (phase) => {
      const gate = Promise.withResolvers<IconDiscovery>()
      const blockers: Promise<unknown>[] = []
      if (phase === 'queued') {
        host.discover.mockReturnValueOnce(gate.promise).mockReturnValueOnce(gate.promise)
        blockers.push(
          icons.preview('main', { workspaceId: id, requestId: 'one' }),
          icons.preview('route', { workspaceId: id, requestId: 'two' })
        )
      } else {
        host.discover.mockReturnValueOnce(gate.promise)
      }
      expect((await read('selection')).status).toBe(phase === 'queued' ? 'queued' : 'scanning')
      if (phase === 'shared') await read('main')
      await vi.waitFor(() => expect(host.discover).toHaveBeenCalledTimes(phase === 'queued' ? 2 : 1))

      await host.access.withImplementation(
        (window) => (window === 'selection' ? null : 'editor'),
        async () => {
          gate.resolve(winner)
          await Promise.all(blockers)
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      )
      if (phase === 'queued') expect(host.get).not.toHaveBeenCalled()
      expect(host.put).toHaveBeenCalledTimes(phase === 'shared' ? 1 : 0)
      expect(notify.mock.calls.map(([window]) => window)).toEqual(phase === 'shared' ? ['main'] : [])
    }
  )

  it('leaves subscribed projects idle until there is new demand', async () => {
    vi.useFakeTimers()
    await Promise.all([read(), read('route')])
    await vi.advanceTimersByTimeAsync(0)
    expect(host.discover).toHaveBeenCalledOnce()
    expect(notify).toHaveBeenCalledTimes(2)
    vi.clearAllMocks()

    await vi.advanceTimersByTimeAsync(60_000)
    for (const operation of [host.lookup, host.inspect, host.get, host.fingerprint, host.discover, notify]) {
      expect(operation).not.toHaveBeenCalled()
    }
    expect((await read()).status).toBe('found')
    expect(host.inspect).toHaveBeenCalledOnce()
    expect(host.discover).not.toHaveBeenCalled()
  })

  it('rechecks Composer layers after 15 minutes and replaces the winner after 24 hours', async () => {
    using clock = vi.spyOn(Date, 'now')
    const start = Date.now()
    clock.mockReturnValue(start)
    const composed = { ...winner, path: 'App.icon/icon.json' }
    host.discover
      .mockResolvedValueOnce(composed)
      .mockImplementation(async (_root, _signal, _used, selection) =>
        typeof selection === 'object' && selection.recheck === composed.path
          ? { ...composed, thumbnail: Buffer.from('changed') }
          : winner
      )
    await loadWinner()
    clock.mockReturnValue(start + 15 * 60_000)
    await read()
    await vi.waitFor(() => expect(saved).toMatchObject({ thumbnail: Buffer.from('changed') }))
    clock.mockReturnValue(start + 24 * 60 * 60_000)
    host.fingerprint.mockRejectedValueOnce(new IncompleteDiscovery())
    await vi.waitFor(async () => expect((await read()).source).toBe(winner.path))
  })

  it('checks a winner after 15 minutes, rediscovers changes and expires only complete misses', async () => {
    using clock = vi.spyOn(Date, 'now')
    clock.mockReturnValue(Date.now())

    await loadWinner()
    const start = Date.now()
    const age = (minutes: number) => clock.mockReturnValue(start + minutes * 60_000)
    age(14)
    await read()
    expect(host.fingerprint).not.toHaveBeenCalled()
    age(15)
    await read()
    await vi.waitFor(() => expect(saved?.checkedAt).toBeGreaterThanOrEqual(start + 15 * 60_000))
    expect(host.discover).toHaveBeenCalledTimes(1)
    age(30)
    host.fingerprint.mockResolvedValue(null)
    host.discover.mockResolvedValueOnce({ status: 'missing' })
    await read()
    await vi.waitFor(() => expect(saved?.status).toBe('missing'))
    age(59)
    expect((await read()).status).toBe('missing')
    age(60)
    await read()
    await vi.waitFor(() => expect(saved?.status).toBe('found'))
  })

  it.each([winner, { status: 'missing' } as const])(
    'retries a failed refresh on demand even when the previous $status entry is fresh',
    async (previous) => {
      vi.useFakeTimers()
      host.discover.mockResolvedValueOnce(previous).mockResolvedValueOnce({ status: 'incomplete' })
      await read()
      await vi.advanceTimersByTimeAsync(0)
      expect(saved?.status).toBe(previous.status)
      await icons.refresh('main', id)
      await vi.advanceTimersByTimeAsync(29_999)
      expect((await read()).status).toBe('incomplete')
      await vi.advanceTimersByTimeAsync(1)
      expect(host.discover).toHaveBeenCalledTimes(2)

      await Promise.all([read(), read('route')])
      await vi.advanceTimersByTimeAsync(0)
      expect(host.discover).toHaveBeenCalledTimes(3)
      expect((await read()).status).toBe('found')
      expect((await read('route')).status).toBe('found')
    }
  )

  it('retains only an eligible winner on failure, including after ambiguity and reconnect', async () => {
    await loadWinner()
    const refresh = async (status: 'incomplete' | 'ambiguous') => {
      host.discover.mockResolvedValueOnce({ status })
      await icons.refresh('main', id)
      await vi.waitFor(async () => expect((await read()).status).toBe(status))
    }
    await refresh('incomplete')
    expect((await read()).thumbnail).toBeTruthy()
    await refresh('ambiguous')
    await refresh('incomplete')
    notify.mockClear()
    icons.disconnect('main')
    await read('route')
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce())
    expect((await read('route')).thumbnail).toBeUndefined()
  })
})
