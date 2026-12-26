import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { SurfaceViews } from '@renderer/services/plugins/surfaceViews'
import type { OutputFor } from '@shared/ipc/types'

import { SurfaceBadge, SurfaceSummary } from '../PluginSurface'

const scope = { sessionId: 'session', workspaceId: 'work', workspacePath: '/repo', isStreaming: false }
const { request, on } = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn(() => () => {}) }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request, on } }))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function reading(count: number, revision: number): OutputFor<'plugin.surface.read'> {
  return {
    badge: { label: String(count), tone: 'error' },
    revision,
    refs: ['detail'],
    summary: {
      elements: [
        { type: 'Text', id: 'check', props: { text: count + ' failed' } },
        { type: 'Button', id: 'inspect', props: { label: 'Inspect', actionRef: 'detail' } }
      ]
    }
  }
}

it('shares one reading between slots, preserves historical data and disconnects stale actions', async () => {
  const saved = reading(3, 1)
  request.mockResolvedValueOnce(saved)
  const views = new SurfaceViews('cherry.demo', 3)
  const open = vi.fn(async () => {})
  const live = render(
    <>
      <SurfaceBadge scope={scope} views={views} />
      <SurfaceSummary scope={scope} views={views} open={open} />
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
  request.mockResolvedValue({ ...reading(3, 4), summary: tasks, refs: ['open-build'] })
  const left = new SurfaceViews('cherry.demo', 3)
  const right = new SurfaceViews('cherry.demo', 3)
  const open = vi.fn(async () => {})
  const first = within(render(<SurfaceSummary scope={scope} views={left} open={open} />).container)
  const other = within(render(<SurfaceSummary scope={scope} views={right} open={open} />).container)
  fireEvent.click(await first.findByRole('radio', { name: 'Failed' }))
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
