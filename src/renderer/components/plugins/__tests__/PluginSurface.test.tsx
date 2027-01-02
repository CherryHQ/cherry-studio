import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest'

import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { SurfaceViews } from '@renderer/services/SurfaceViews'
import type { OutputFor } from '@shared/ipc/types'
import { surfaceReading } from '@shared/utils/pluginSurfaces'

import { SurfaceBadge, SurfaceContent } from '../PluginSurface'
import { SurfaceGenUi } from '../SurfaceDocument'

vi.unmock('@cherrystudio/ui')

const scope = { sessionId: 'session', workspaceId: 'work', workspacePath: '/repo', isStreaming: false }
const { request, on, resets, events } = vi.hoisted(() => {
  const events = new Map<string, (event: unknown) => void>()
  const resets = new Set<(event: { pluginId: string; generation: number }) => void>()
  return {
    request: vi.fn(),
    resets,
    events,
    on: (name: string, listener: Parameters<typeof resets.add>[0]) => {
      if (name === 'plugin.surface.reset') resets.add(listener)
      else events.set(name, listener as (event: unknown) => void)
      return () => {
        resets.delete(listener)
        events.delete(name)
      }
    }
  }
})
vi.mock('@renderer/ipc', () => ({ ipcApi: { request, on } }))
afterEach(() => {
  cleanup()
  resets.clear()
  events.clear()
  vi.useRealTimers()
  request.mockReset()
})

function reading(count: number, revision: number): OutputFor<'plugin.surface.read'> {
  return {
    badge: { label: String(count), tone: 'error' },
    revision,
    bindings: [{ kind: 'page', ref: 'detail', slot: 'summary' }],
    summary: {
      elements: [
        { type: 'Text', id: 'check', props: { text: count + ' failed' } },
        { type: 'Button', id: 'inspect', props: { label: 'Inspect', actionRef: 'detail' } }
      ]
    }
  }
}

it('restores a read-only disk badge for the mounted owner and retires it on a clear or a live result', async () => {
  const pending = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockReturnValueOnce(pending.promise)
  const views = new SurfaceViews('cherry.demo', 3)
  const activate = vi.fn().mockResolvedValue(undefined)
  const app = render(<SurfaceBadge scope={scope} views={views} onActivate={activate} />)
  await act(async () => {})
  const event = {
    pluginId: 'cherry.demo',
    generation: 3,
    instance: request.mock.calls[0][1].instance,
    requestId: request.mock.calls[0][1].requestId,
    snapshot: { badge: { label: '#42', tone: 'neutral' }, expiresAt: Date.now() + 60_000 }
  }
  const restore = events.get('plugin.surface.badge_cached')!
  act(() => restore({ ...event, instance: 'retired-owner' }))
  expect(app.queryByText('#42')).toBeNull()
  act(() => restore(event))
  expect(app.getByRole('img', { name: '#42' })).toBeVisible()
  expect(app.queryByRole('button', { name: '#42' })).toBeNull()
  await act(async () => pending.resolve({ revision: 1, bindings: [], badgeUnavailable: true }))
  expect(app.getByRole('img', { name: '#42' })).toBeVisible()
  act(() => events.get('plugin.storage_cleared')?.({ pluginId: 'cherry.demo', scope: 'cache', cacheEpoch: 1 }))
  expect(app.queryByText('#42')).toBeNull()

  request.mockResolvedValueOnce({ ...reading(1, 2), badge: { label: '#43', tone: 'neutral', opensSummary: true } })
  await act(() => views.refresh())
  act(() => restore(event))
  expect(app.queryByText('#42')).toBeNull()
  await userEvent.click(app.getByRole('button', { name: '#43' }))
  expect(activate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ slot: 'badge', revision: 2 }))
  act(() => views.dispose())
})

it('keeps the previous account badge hidden while a remounted sidebar is waiting for identity verification', async () => {
  const next = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockResolvedValueOnce(reading(42, 1))
  const views = new SurfaceViews('cherry.demo', 3)
  const badge = <SurfaceBadge scope={scope} views={views} />
  const app = render(badge)
  await app.findByRole('img', { name: '42' })
  app.rerender(null)

  request.mockReturnValueOnce(next.promise)
  app.rerender(badge)
  expect(app.queryByText('42')).toBeNull()
  await act(async () => next.resolve(reading(43, 1)))
  expect(app.getByRole('img', { name: '43' })).toBeVisible()
  act(() => views.dispose())
})

it('ignores a pre-clear badge preview and does not restore a live result from that read on the next mount', async () => {
  const pending = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockReturnValueOnce(pending.promise)
  const views = new SurfaceViews('cherry.demo', 3)
  const badge = <SurfaceBadge scope={scope} views={views} />
  const app = render(badge)
  await act(async () => {})
  const { instance, requestId } = request.mock.calls[0][1]
  act(() => events.get('plugin.storage_cleared')?.({ pluginId: 'cherry.demo', scope: 'cache', cacheEpoch: 1 }))
  act(() =>
    events.get('plugin.surface.badge_cached')?.({
      pluginId: 'cherry.demo',
      generation: 3,
      instance,
      requestId,
      snapshot: { badge: { label: '42', tone: 'neutral' }, expiresAt: Date.now() + 60_000 }
    })
  )
  expect(app.queryByText('42')).toBeNull()

  await act(async () => pending.resolve(reading(42, 1)))
  expect(app.getByRole('img', { name: '42' })).toBeVisible()
  app.rerender(null)
  const fresh = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockReturnValueOnce(fresh.promise)
  app.rerender(badge)
  expect(app.queryByText('42')).toBeNull()
  await act(async () => fresh.resolve(reading(43, 1)))
  expect(app.getByRole('img', { name: '43' })).toBeVisible()
  act(() => views.dispose())
})

it('keeps the full badge name and only activates an explicitly bound host control, including on text fallback', async () => {
  const user = userEvent.setup()
  const label = '#42 · 2 checks failed'
  const snapshot = (revision: number, content: unknown) =>
    surfaceReading.parse({
      revision,
      bindings: [{ kind: 'page', slot: 'badge', ref: 'review' }],
      badge: { label, tone: 'error', actionRef: 'review', content }
    })
  request.mockResolvedValueOnce(snapshot(1, { elements: [{ type: 'Text', id: 'n', props: { text: '#42' } }] }))
  const views = new SurfaceViews('cherry.demo', 3)
  const activate = vi.fn().mockResolvedValue(undefined)
  const parent = vi.fn()
  const row = (onActivate?: () => Promise<void>) => (
    <div onClick={parent}>
      <SurfaceBadge scope={scope} views={views} onActivate={onActivate} />
      <button type="button">Next</button>
    </div>
  )
  const app = render(row())
  const pane = within(app.container)
  const name = { name: label }
  expect((await pane.findByRole('img', name)).title).toBe(label)
  await user.tab()
  expect(pane.getByRole('button', { name: 'Next' })).toHaveFocus()
  app.rerender(row(activate))
  await user.tab({ shift: true })
  const button = pane.getByRole('button', name)
  expect(button).toHaveFocus()
  await user.keyboard('{Enter} ')
  await user.click(within(button).getByText('#42'))
  expect(activate).toHaveBeenCalledTimes(3)
  expect(parent).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(snapshot(2, { elements: [{ type: 'Button', id: 'bad', props: { label: 'Go' } }] }))
  await act(() => views.refresh())
  fireEvent(window, new Event('resize'))
  expect(button).toHaveFocus()
  expect(button.title).toBe(label)
  expect(within(button).getByText(label)).toBeTruthy()
  await user.keyboard('{Enter}')
  expect(activate).toHaveBeenCalledTimes(4)
  app.rerender(row())
  expect(pane.queryByRole('button', name)).toBeNull()
  expect(pane.getByTitle(label)).toHaveAccessibleName(label)
  fireEvent.click(button)
  expect(activate).toHaveBeenCalledTimes(4)
  act(() => views.dispose())
})

it('gives interactive badges distinct hover affordance and activates summary badges', async () => {
  const user = userEvent.setup()
  const label = '#42 · Failed · +1'
  request.mockResolvedValueOnce(
    surfaceReading.parse({
      revision: 3,
      bindings: [{ kind: 'summary', slot: 'badge', ref: 'summary' }],
      badge: {
        label,
        tone: 'error',
        opensSummary: true,
        content: {
          elements: [
            { type: 'Stack', id: 's', props: { direction: 'horizontal' }, children: ['n', 'm'] },
            { type: 'Text', id: 'n', props: { text: '#42', variant: 'caption' } },
            { type: 'Text', id: 'm', props: { text: '+1', variant: 'caption', tone: 'muted' } }
          ]
        }
      }
    })
  )
  const views = new SurfaceViews('cherry.demo', 3)
  const activate = vi.fn().mockResolvedValue(undefined)
  const app = render(<SurfaceBadge scope={scope} views={views} onActivate={activate} />)
  const pane = within(app.container)
  const button = await pane.findByRole('button', { name: label })
  expect(button.className).toContain('group/badge')
  expect(button.className).toContain('hover:bg-secondary-hover')
  const numberEl = within(button).getByText('#42')
  expect(numberEl.className).toContain('group-hover/badge:underline')
  expect(numberEl.className).toContain('group-hover/badge:text-foreground')
  await user.click(button)
  expect(activate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pluginId: 'cherry.demo', generation: 3, revision: 3, slot: 'badge', ref: 'summary' })
  )

  // Passive badges omit interactive group and hover surface classes.
  app.rerender(<SurfaceBadge scope={scope} views={views} />)
  const passive = pane.getByRole('img', { name: label })
  expect(passive.className).not.toContain('group/badge')
  expect(passive.className).not.toContain('hover:bg-secondary-hover')
  act(() => views.dispose())
})

it('ignores extra styling and JSX overrides on plugin documents and their hints', async () => {
  type Props = ComponentProps<typeof SurfaceGenUi>
  expectTypeOf<Extract<keyof Props, 'style' | 'className' | 'actionHint' | 'imageComponent'>>().toEqualTypeOf<never>()
  const extras = { className: 'untrusted-style', style: { opacity: 0.23 } }
  const props = {
    input: reading(3, 1).summary,
    actions: new Map([['detail', vi.fn()]]),
    hint: {
      actionRef: 'detail',
      content: { elements: [{ id: 'preview', type: 'Text' as const, props: { text: 'Approved preview' } }] },
      ...extras
    },
    actionHint: { actionRef: 'detail', content: <span>Injected preview</span> },
    ...extras
  }
  const app = render(<SurfaceGenUi {...props} layout="inline" interactive />)
  fireEvent.keyDown(document, { key: 'Tab' })
  await act(async () => app.getByRole('button', { name: 'Inspect' }).focus())
  expect(await app.findByRole('tooltip')).toHaveTextContent('Approved preview')
  expect(document.querySelector('.untrusted-style, [style*="0.23"]')).toBeNull()
})

it('shares one reading between slots, preserves historical data and disconnects stale actions', async () => {
  const saved = reading(3, 1)
  request.mockResolvedValueOnce(saved)
  const views = new SurfaceViews('cherry.demo', 3)
  const open = vi.fn(async () => {})
  const live = render(
    <>
      <SurfaceBadge scope={scope} views={views} />
      <SurfaceContent scope={scope} views={views} open={open} />
    </>
  )
  const pane = within(live.container)
  await pane.findByText('3 failed')
  expect(pane.getByText('3')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(1)
  const replay = within(render(<GenUiRenderer input={saved.summary} interactive />).container)
  expect(replay.getByRole<HTMLButtonElement>('button', { name: 'Inspect' }).disabled).toBe(true)
  request.mockResolvedValueOnce(reading(1, 2))
  await act(() => views.refresh())
  expect(pane.getByText('1 failed')).toBeTruthy()
  expect(pane.getByText('1')).toBeTruthy()
  expect(replay.getByText('3 failed')).toBeTruthy()
  fireEvent.click(pane.getByRole('button', { name: 'Inspect' }))
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ pluginId: 'cherry.demo', generation: 3, revision: 2, ref: 'detail' })
  )
  request.mockRejectedValueOnce(new Error('Malformed refresh'))
  await act(() => views.refresh())
  expect(pane.getByText('1 failed')).toBeTruthy()
  expect(pane.getByRole<HTMLButtonElement>('button', { name: 'Inspect' }).disabled).toBe(true)
  request.mockResolvedValueOnce(reading(1, 4))
  await act(() => views.refresh())
  expect(open).toHaveBeenCalledTimes(1)
  live.unmount()
  expect(request).toHaveBeenLastCalledWith(
    'plugin.surface.release',
    expect.objectContaining({ instance: request.mock.calls[0][1].instance })
  )
  views.dispose()
})

it('removes a previous scope synchronously and ignores late reads from retired mounts', async () => {
  const pending = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockImplementation((path: string) => (path === 'plugin.surface.read' ? pending.promise : Promise.resolve()))
  const views = new SurfaceViews('cherry.demo', 1)
  const live = render(<SurfaceBadge views={views} scope={scope} />)
  await act(async () => {})
  const first = request.mock.calls[0][1].instance
  request.mockImplementation((path: string) =>
    Promise.resolve(path === 'plugin.surface.read' ? reading(1, 1) : undefined)
  )
  live.rerender(<SurfaceBadge views={views} scope={{ ...scope, workspaceId: 'new' }} />)
  await within(live.container).findByText('1')
  expect(request.mock.calls.at(-1)?.[1].instance).not.toBe(first)
  await act(async () => pending.resolve(reading(3, 99)))
  expect(live.container.textContent).toBe('1')
  act(() => views.dispose())
  expect(live.container.textContent).toBe('')
})

it('keeps view filters local across windows and never rolls a live reading back', async () => {
  const { default: tasks } = await import('@cherrystudio/gen-ui-protocol/fixtures/tasks.json')
  request.mockResolvedValue({
    ...reading(3, 4),
    summary: tasks,
    bindings: [{ kind: 'page', ref: 'open-build', slot: 'summary' }]
  })
  const left = new SurfaceViews('cherry.demo', 3)
  const right = new SurfaceViews('cherry.demo', 3)
  const open = vi.fn(async () => {})
  const first = within(render(<SurfaceContent scope={scope} views={left} open={open} />).container)
  const other = within(render(<SurfaceContent scope={scope} views={right} open={open} />).container)
  fireEvent.click(await first.findByRole('radio', { name: 'Failed' }))
  fireEvent(window, new Event('resize'))
  expect(request).toHaveBeenCalledTimes(2)
  expect(first.getAllByRole('row')).toHaveLength(2)
  expect(other.getAllByRole('row')).toHaveLength(3)
  const before = request.mock.calls[0][1].instance
  expect(request.mock.calls[1][1].instance).not.toBe(before)
  request.mockResolvedValueOnce(reading(99, 2))
  await act(() => left.refresh())
  expect(first.getAllByRole('row')).toHaveLength(2)
  expect(open).not.toHaveBeenCalled()
  act(() => {
    left.dispose()
    right.dispose()
  })
})

it('refreshes one shared reading after a server mutation and ignores a pre-mutation flight', async () => {
  const pending = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(reading(1, 2)).mockResolvedValueOnce(reading(0, 3))
  const views = new SurfaceViews('cherry.demo', 3)
  const live = render(
    <>
      <SurfaceBadge scope={scope} views={views} />
      <SurfaceContent scope={scope} views={views} open={vi.fn()} />
    </>
  )
  await act(async () => {})
  const event = { pluginId: 'cherry.demo', generation: 3, instance: request.mock.calls[0][1].instance }
  act(() => {
    events.get('plugin.surface.invalidate')?.({ ...event, pluginId: 'another.plugin' })
    events.get('plugin.surface.invalidate')?.({ ...event, generation: 2 })
    events.get('plugin.surface.invalidate')?.({ ...event, instance: 'another-session' })
    events.get('plugin.event')?.({ pluginId: event.pluginId, event: 'item.updated', source: 'mutation' })
  })
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => events.get('plugin.surface.invalidate')?.(event))
  expect(request).toHaveBeenCalledTimes(2)
  await act(async () => pending.resolve(reading(3, 1)))
  const pane = within(live.container)
  expect(pane.getByText('1 failed')).toBeTruthy()
  expect(pane.getByText('1')).toBeTruthy()
  await act(async () => views.invalidate())
  expect(pane.getByText('0 failed')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(3)
  live.unmount()
  views.dispose()
  expect(events.size).toBe(0)
})

it('releases hidden slots and picks up the current result after returning without a background poll', async () => {
  vi.useFakeTimers()
  using hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  request.mockImplementation(async (name: string) => (name === 'plugin.surface.read' ? reading(3, 1) : undefined))
  const views = new SurfaceViews('cherry.demo', 3)
  const visible = { ...scope, environmentId: null, locale: 'en-us' }
  const off = views.subscribe(visible, 'badge', vi.fn())
  await vi.advanceTimersByTimeAsync(0)
  const first = views.current(visible)!
  expect(first.badge?.label).toBe('3')
  hidden.mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(request).toHaveBeenLastCalledWith('plugin.surface.release', first.owner)
  request.mockClear()
  await expect(
    views.invoke(visible, { ...first.owner, revision: first.revision, slot: 'summary', ref: 'read-3' })
  ).rejects.toThrow()
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(180_000)
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(reading(5, 1))
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledOnce()
  expect(views.current(visible)?.owner.instance).not.toBe(first.owner.instance)
  expect(views.current(visible)?.badge?.label).toBe('5')
  off()
  views.dispose()
})

it('polls shared slots once per minute and replaces a reset owner even with a read in flight', async () => {
  vi.useFakeTimers()
  const pending = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  const next = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request
    .mockResolvedValueOnce(reading(3, 1))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(next.promise)
  const views = new SurfaceViews('cherry.demo', 3)
  const environment = { id: 'env', pluginId: 'builtin.vcs', provisionerId: 'worktree', path: '/repo', name: 'Review' }
  const live = render(
    <>
      <SurfaceBadge scope={{ ...scope, environment }} views={views} />
      <SurfaceContent scope={{ ...scope, environment: { ...environment } }} views={views} open={vi.fn()} />
    </>
  )
  const pane = within(live.container)
  await act(async () => vi.advanceTimersByTimeAsync(59_999))
  expect(pane.getByText('3 failed')).toBeTruthy()
  expect(pane.getByText('3')).toBeTruthy()
  act(() => {
    for (const reset of resets) {
      reset({ pluginId: 'cherry.other', generation: 3 })
      reset({ pluginId: 'cherry.demo', generation: 2 })
    }
  })
  expect(request).toHaveBeenCalledTimes(1)
  const { instance, scope: source } = request.mock.calls[0][1]
  expect(source.environmentId).toBe('env')
  expect(source.environment).toBeUndefined()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1][1].instance).toBe(instance)
  act(() => {
    for (const reset of resets) reset({ pluginId: 'cherry.demo', generation: 3 })
  })
  expect(live.container.textContent).toBe('')
  expect(request).toHaveBeenNthCalledWith(3, 'plugin.surface.release', expect.objectContaining({ instance }))
  expect(request).toHaveBeenNthCalledWith(4, 'plugin.surface.read', expect.objectContaining({ scope: source }))
  expect(request.mock.calls[3][1].instance).not.toBe(instance)
  await act(async () => next.resolve(reading(1, 1)))
  await act(async () => pending.resolve(reading(9, 99)))
  expect(pane.getByText('1 failed')).toBeTruthy()
  expect(pane.getByText('1')).toBeTruthy()
  live.unmount()
  views.dispose()
  expect(resets.size).toBe(0)
  await act(async () => vi.advanceTimersByTimeAsync(60_000))
  expect(request).toHaveBeenCalledTimes(5)
})

it('recovers a rejected selection only for the reading that initiated it', async () => {
  const views = new SurfaceViews('cherry.demo', 1)
  const delayed = Promise.withResolvers<void>()
  const open = vi.fn().mockRejectedValueOnce(new Error('retired')).mockReturnValueOnce(delayed.promise)
  request.mockResolvedValueOnce(reading(4, 1)).mockResolvedValueOnce(reading(2, 1)).mockResolvedValue(reading(1, 2))
  const live = render(
    <>
      <SurfaceContent scope={scope} views={views} open={open} />
      <SurfaceBadge scope={{ ...scope, sessionId: 'other' }} views={views} />
    </>
  )
  const pane = within(live.container)
  fireEvent.click(await pane.findByRole('button', { name: 'Inspect' }))
  await pane.findByText('1 failed')
  expect(pane.getByText('2')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(3)
  expect(request.mock.calls[2]).toEqual(request.mock.calls[0])
  fireEvent.click(pane.getByRole('button', { name: 'Inspect' }))
  request.mockResolvedValue(reading(3, 3))
  await act(() => views.refresh())
  await act(async () => delayed.reject(new Error('late rejection')))
  expect(request).toHaveBeenCalledTimes(5)
  act(() => views.dispose())
})

it('refreshes translated readings while keeping only the latest selection for the workspace', async () => {
  const views = new SurfaceViews('cherry.demo', 3)
  const en = { sessionId: 's', workspaceId: 'work', workspacePath: '/repo', environmentId: 'tree', locale: 'en-us' }
  const zh = { ...en, locale: 'zh-cn' }
  request.mockResolvedValueOnce(reading(1, 1)).mockResolvedValueOnce(reading(2, 2))
  const offEn = views.subscribe(en, 'badge', vi.fn())
  const offZh = views.subscribe(zh, 'badge', vi.fn())
  await views.refresh()
  expect(views.current(en)?.owner.instance).not.toBe(views.current(zh)?.owner.instance)
  for (const [source, token] of [
    [en, 'first'],
    [zh, 'latest']
  ] as const) {
    const current = views.current(source)!
    request.mockResolvedValueOnce({ kind: 'page', token })
    await views.navigate(source, {
      ...current.owner,
      revision: current.revision,
      ref: current.bindings[0].ref,
      slot: 'summary'
    })
  }
  expect(views.target(en)).toBe('latest')
  expect(views.target({ ...en, environmentId: 'other' })).toBeUndefined()
  offEn()
  offZh()
  views.dispose()
})

it('projects the environment label only to its owner and refreshes it on rename', async () => {
  const environment = {
    id: 'env',
    name: 'repo (feat/one)',
    path: '/other',
    pluginId: 'cherry.owner',
    provisionerId: 'tree'
  }
  const views = new SurfaceViews('cherry.owner', 1)
  request.mockImplementation(async (method, input) => {
    if (method !== 'plugin.surface.read') return
    return { ...reading(1, 1), badge: { label: input.scope.environment?.label ?? 'unknown', tone: 'neutral' } }
  })
  const live = render(<SurfaceBadge views={views} scope={{ ...scope, environment }} />)
  const pane = within(live.container)
  expect(await pane.findByText('feat/one')).toBeTruthy()
  expect(request.mock.calls[0][1].scope.environment).toEqual({ provisionerId: 'tree', label: 'feat/one' })
  live.rerender(<SurfaceBadge views={views} scope={{ ...scope, environment: { ...environment, name: 'feat/two' } }} />)
  expect(await pane.findByText('feat/two')).toBeTruthy()
  expect(pane.queryByText('feat/one')).toBeNull()
  live.unmount()
  views.dispose()
})

it('coalesces mount demand, drops the summary on shrink and ignores the late larger reading', async () => {
  const pending = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  const source = { sessionId: 's', workspaceId: 'work', workspacePath: '/repo', environmentId: null, locale: 'en-us' }
  const views = new SurfaceViews('cherry.demo', 3)
  const demand: string[][] = []
  request.mockImplementation(async (name, input) => {
    if (name !== 'plugin.surface.read') return
    demand.push(input.demand)
    return demand.length === 2
      ? pending.promise
      : { revision: demand.length, bindings: [], badge: { label: 'Current', tone: 'neutral' } }
  })
  const badge = views.subscribe(source, 'badge', vi.fn())
  await views.refresh()
  expect(demand).toEqual([['badge']])
  const first = views.subscribe(source, 'summary', vi.fn())
  const second = views.subscribe(source, 'summary', vi.fn())
  await Promise.resolve()
  expect(demand).toEqual([['badge'], ['badge', 'summary']])
  first()
  await Promise.resolve()
  expect(demand).toHaveLength(2)
  second()
  await Promise.resolve()
  await views.refresh()
  pending.resolve(reading(10, 99))
  await Promise.resolve()
  expect(demand).toEqual([['badge'], ['badge', 'summary'], ['badge']])
  expect(views.current(source)?.summary).toBeUndefined()
  expect(views.current(source)?.badge?.label).toBe('Current')
  badge()
  expect(request).toHaveBeenLastCalledWith(
    'plugin.surface.release',
    expect.objectContaining({ pluginId: 'cherry.demo' })
  )
  views.dispose()
})

it('renders an inline summary once and exposes its preview on keyboard focus without invoking the action', async () => {
  request.mockResolvedValue({
    ...reading(3, 1),
    summary: {
      elements: [
        { type: 'Button', id: 'inspect', props: { label: 'Inspect', actionRef: 'detail' } },
        { type: 'Menu', id: 'menu', props: { label: 'More', compact: true }, children: ['edit'] },
        { type: 'Button', id: 'edit', props: { label: 'Edit', actionRef: 'edit' } }
      ]
    },
    bindings: [
      { kind: 'page', slot: 'summary', ref: 'detail' },
      { kind: 'page', slot: 'summary', ref: 'edit' }
    ],
    summaryInline: {
      hint: { actionRef: 'detail', content: { elements: [{ type: 'Text', id: 'tests', props: { text: 'Tests +3' } }] } }
    }
  })
  const views = new SurfaceViews('cherry.demo', 3)
  const open = vi.fn(async () => {})
  const renderSection = vi.fn((body) => body)
  const app = render(<SurfaceContent scope={scope} views={views} open={open} renderSection={renderSection} />)
  const button = await within(app.container).findByRole('button', { name: 'Inspect' })
  expect(renderSection).not.toHaveBeenCalled()
  fireEvent.keyDown(document, { key: 'Tab' })
  await act(async () => button.focus())
  await waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Tests +3'))
  expect(button.getAttribute('aria-describedby')).toBe(document.querySelector('[role="tooltip"]')?.id)
  const menu = within(app.container).getByRole('button', { name: 'More' })
  await act(async () => menu.focus())
  await waitFor(() => expect(document.querySelector('[role="tooltip"]')).toBeNull())
  expect(open).not.toHaveBeenCalled()
  fireEvent.click(button)
  expect(open).toHaveBeenCalledOnce()
  act(() => views.dispose())
})

it('keeps an unchanged inline menu open across focus refreshes and closes it when its choices change', async () => {
  const row = (revision: number, label = 'Commit') => ({
    revision,
    summaryInline: {},
    summary: {
      elements: [
        { type: 'Menu', id: 'menu', props: { label: 'More', compact: true }, children: ['item'] },
        { type: 'Button', id: 'item', props: { label, actionRef: 'commit' } }
      ]
    },
    bindings: [{ kind: 'host', slot: 'summary', ref: 'commit' }]
  })
  request.mockResolvedValueOnce(row(1))
  const views = new SurfaceViews('cherry.demo', 3)
  const open = vi.fn(async () => {})
  const app = render(<SurfaceContent scope={scope} views={views} open={open} />)
  const menu = await within(app.container).findByRole('button', { name: 'More' })
  const show = async () => {
    fireEvent.keyDown(menu, { key: 'Enter' })
    await within(document.body).findByRole('menuitem', { name: 'Commit' })
  }
  await show()
  request.mockResolvedValueOnce(row(2))
  await act(() => views.refresh())
  fireEvent.click(within(document.body).getByRole('menuitem', { name: 'Commit' }))
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ revision: 2, ref: 'commit' }))
  await show()
  request.mockResolvedValueOnce(row(3, 'Push'))
  await act(() => views.refresh())
  await waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull())
  expect(open).toHaveBeenCalledOnce()
  act(() => views.dispose())
})
