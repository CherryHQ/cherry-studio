import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { ViewRequest } from '@cherrystudio/plugin-sdk/gen-ui/worker'
import { SurfaceViews } from '@renderer/services/SurfaceViews'
import type { OutputFor } from '@shared/ipc/types'

import { SurfaceBadge, SurfaceContent, useSurfaceSetup } from '../PluginSurface'

const request = vi.hoisted(() => vi.fn())
const notify = vi.hoisted(() => vi.fn())
vi.mock('@renderer/hooks/plugins/pluginScope', () => ({ useWindow: () => ({ notify }) }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request, on: () => () => {} } }))

const scope = { sessionId: 'session', workspaceId: 'work', workspacePath: '/repo', isStreaming: false }
const workers: ViewWorker[] = []
const revoked = vi.fn()

class ViewWorker {
  onmessage?: (event: { data: string }) => void
  onerror?: () => void
  terminate = vi.fn()
  postMessage = vi.fn<(message: ViewRequest) => void>()
  constructor() {
    workers.push(this)
  }
  get latest() {
    return this.postMessage.mock.calls.at(-1)![0]
  }
  emit(data: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) }))
  }
}

beforeEach(() => {
  vi.stubGlobal('Worker', ViewWorker)
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:trial'
      static revokeObjectURL = revoked
    }
  )
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  workers.length = 0
  request.mockReset()
  notify.mockClear()
  revoked.mockReset()
})

const row = (n: number) => ({
  type: 'Button' as const,
  id: 'pr' + n,
  props: { label: 'Open ' + n, actionRef: 'read-' + n }
})
function reading(revision: number, n: number): OutputFor<'plugin.surface.read'> {
  return {
    revision,
    badge: { label: '2 checks', tone: 'error' },
    bindings: [
      { kind: 'page', slot: 'header', ref: 'header' },
      { kind: 'page', slot: 'summary', ref: 'read-' + n },
      { kind: 'page', slot: 'summary', ref: 'read-7' }
    ],
    viewProps: { summary: { n } },
    header: { elements: [{ type: 'Button', id: 'header', props: { label: 'Header', actionRef: 'header' } }] },
    summary: {
      elements: [
        { ...row(n), children: ['title'] },
        { type: 'Text', id: 'title', props: { text: 'Review #' + n } },
        row(7)
      ]
    }
  }
}
function frame(worker: ViewWorker, n = 42, counter = 1) {
  const { mountId, revision } = worker.latest
  return {
    mountId,
    revision,
    frame: counter,
    events: [{ id: 'filter', eventId: 1 }],
    elements: [{ id: 'filter', type: 'Button', props: { label: counter === 1 ? 'Filter' : 'Restore' } }, row(n)]
  }
}
function fixture() {
  request.mockImplementation(async (path: string) => (path === 'plugin.surface.read' ? reading(1, 42) : undefined))
  const views = new SurfaceViews('cherry.demo', 3, {
    protocol: 1,
    digest: 'a'.repeat(128),
    summary: { id: 'list', source: 'trial' }
  })
  const open = vi.fn(async () => {})
  return { views, open, scope }
}

it('renders setup and badge content without starting the available summary Worker', async () => {
  const { views } = fixture()
  const content = (text: string) => ({ elements: [{ type: 'Text', id: 'state', props: { text } }] })
  request.mockImplementation(async (method) =>
    method === 'plugin.surface.status'
      ? { ready: true, label: 'Ready', content: content('Signed in') }
      : { ...reading(1, 42), badge: { label: '2 checks', tone: 'error', content: content('2 failed') } }
  )
  function Setup() {
    return useSurfaceSetup(views.pluginId, 3, { titleKey: 'Setup', recheckKey: 'Check' }).content
  }
  const app = render(
    <>
      <Setup />
      <SurfaceBadge views={views} scope={scope} />
    </>
  )
  expect(await app.findByText('Signed in')).toBeTruthy()
  expect(await app.findByText('2 failed')).toBeTruthy()
  expect(workers).toHaveLength(0)
  expect(request).toHaveBeenCalledTimes(2)
  act(() => views.dispose())
})

it('restores the approved header binding on rejection and ignores later frames from the retired view', async () => {
  const props = fixture()
  props.views.workers = { ...props.views.workers!, header: { id: 'shortcut', source: 'trial' } }
  const snapshot = reading(1, 42)
  request.mockResolvedValueOnce({ ...snapshot, viewProps: { header: { n: 42 } } })
  const app = render(<SurfaceContent {...props} slot="header" />)
  await app.findByRole('button', { name: 'Header' })
  const [worker] = workers
  const group = frame(worker)
  const live = { ...group, elements: [group.elements[0], ...snapshot.header!.elements] }
  worker.emit(live)
  expect(app.getByText('Filter')).toBeTruthy()
  fireEvent.click(app.getByRole('button', { name: 'Header' }))
  worker.emit(frame(worker, 42, 2))
  expect(app.queryByText('Filter')).toBeNull()
  worker.emit({ ...live, frame: 3 })
  expect(app.queryByText('Filter')).toBeNull()
  fireEvent.click(app.getByRole('button', { name: 'Header' }))
  expect(props.open).toHaveBeenCalledTimes(2)
  const action = expect.objectContaining({ slot: 'header', ref: 'header', revision: 1 })
  expect(props.open).toHaveBeenNthCalledWith(1, action)
  expect(props.open).toHaveBeenNthCalledWith(2, action)
  act(() => props.views.dispose())
})

it('restores newly approved code in a mounted summary and withdraws it without changing generations', async () => {
  const views = new SurfaceViews('cherry.demo', 3)
  let approved = false
  let generation = 2
  request.mockImplementation(async (path: string) => {
    if (path === 'plugin.surface.read') {
      const result = reading(1, 42)
      return approved ? result : { ...result, viewProps: undefined }
    }
    if (path === 'plugin.ui_manifest') {
      return {
        pluginId: 'cherry.demo',
        generation,
        kind: 'surfaces',
        declaration: { summary: { id: 'list', labelKey: 'reviews' } },
        workers: { protocol: 1, digest: 'a'.repeat(128), summary: { id: 'list', source: 'trial' } }
      }
    }
    return undefined
  })
  const summary = within(render(<SurfaceContent views={views} scope={scope} open={vi.fn()} />).container)
  await summary.findByText('Review #42')
  const reset = () =>
    act(async () => {
      views.reset(true)
      await views.refresh()
    })
  approved = true
  await reset()
  expect(workers).toHaveLength(0)
  generation = 3
  await reset()
  expect(workers).toHaveLength(1)
  workers[0].emit(frame(workers[0]))
  expect(summary.getByText('Filter')).toBeTruthy()
  approved = false
  await reset()
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  expect(summary.getByText('Review #42')).toBeTruthy()
  expect(summary.queryByText('Filter')).toBeNull()
})

it('mounts only expanded views, isolates clicks and retires handlers across shared readings', async () => {
  const props = fixture()
  const badge = render(<SurfaceBadge {...props} />)
  const first = render(<SurfaceContent {...props} renderSection={() => null} />)
  await within(badge.container).findByText('2 checks')
  expect(workers).toHaveLength(0)
  first.rerender(<SurfaceContent {...props} />)
  const second = render(<SurfaceContent {...props} />)
  expect(workers).toHaveLength(2)
  const [a, b] = workers
  expect(a.latest).toEqual({ kind: 'render', mountId: expect.any(String), revision: 1, props: { n: 42 } })
  expect(a.latest.mountId).not.toBe(b.latest.mountId)
  const old = frame(a)
  a.emit(old)
  b.emit(frame(b))
  const left = within(first.container)
  const right = within(second.container)
  fireEvent.click(left.getByText('Filter'))
  expect(a.latest).toEqual({ kind: 'click', mountId: old.mountId, revision: 1, frame: 1, eventId: 1 })
  a.emit(frame(a, 42, 2))
  a.emit(old)
  expect(left.getByText('Restore')).toBeTruthy()
  expect(right.getByText('Filter')).toBeTruthy()
  expect(b.postMessage).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledOnce()
  expect(props.open).not.toHaveBeenCalled()

  const oldButton = left.getByRole('button', { name: 'Open 42' })
  request.mockResolvedValueOnce(reading(2, 17))
  await act(() => props.views.refresh())
  expect(workers).toHaveLength(2)
  expect(request).toHaveBeenCalledTimes(2)
  expect(a.latest).toMatchObject({ revision: 2, props: { n: 17 }, mountId: old.mountId })
  expect(left.queryByText('Restore')).toBeNull()
  expect(left.getByText('Review #17')).toBeTruthy()
  a.emit({ ...old, frame: 3 })
  fireEvent.click(oldButton)
  expect(props.open).not.toHaveBeenCalled()
  a.emit(frame(a, 17))
  expect(left.queryByText('Open 7')).toBeNull()
  fireEvent.click(left.getByText('Review #17'))
  expect(props.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: 2, ref: 'read-17' }))

  const late = a.onmessage
  first.unmount()
  expect(a.terminate).toHaveBeenCalledOnce()
  late?.({ data: JSON.stringify(old) })
  expect(b.terminate).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(2)
  b.emit(frame(b, 17))
  fireEvent.click(right.getByText('Filter'))
  expect(b.latest.kind).toBe('click')
  request.mockRejectedValueOnce(new Error('Offline'))
  await act(() => props.views.refresh())
  expect(b.terminate).toHaveBeenCalledOnce()
  expect(right.queryByText('Filter')).toBeNull()
  expect(right.getByRole<HTMLButtonElement>('button', { name: 'Open 17' }).disabled).toBe(true)
  expect(props.open).toHaveBeenCalledTimes(1)
  second.unmount()
  badge.unmount()
  expect(request).toHaveBeenLastCalledWith('plugin.surface.release', expect.anything())
  props.views.dispose()
})

it('keeps the ninth summary usable and reclaims capacity when another view closes', async () => {
  const props = fixture()
  const first = render(<SurfaceContent {...props} />)
  await within(first.container).findByText('Open 7')
  for (let i = 1; i < 8; i++) render(<SurfaceContent {...props} />)
  const overflow = within(render(<SurfaceContent {...props} />).container)
  expect(workers).toHaveLength(8)
  fireEvent.click(overflow.getByText('Open 7'))
  expect(props.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ref: 'read-7' }))
  first.unmount()
  const next = within(render(<SurfaceContent {...props} />).container)
  expect(workers).toHaveLength(9)
  workers[8].emit(frame(workers[8]))
  expect(next.getByText('Filter')).toBeTruthy()
  expect(request).toHaveBeenCalledOnce()
  act(() => props.views.dispose())
})

it('retires only the flooding view and leaves its sibling interactive', async ({ onTestFinished }) => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(100)
  onTestFinished(() => now.mockRestore())
  const props = fixture()
  const first = within(render(<SurfaceContent {...props} />).container)
  await first.findByText('Open 7')
  const second = within(render(<SurfaceContent {...props} />).container)
  const [a, b] = workers
  b.emit(frame(b))
  act(() => {
    for (let i = 1; i <= 60; i++) a.emit(frame(a, 42, i))
  })
  expect(first.getByText('Restore')).toBeTruthy()
  a.emit(frame(a, 42, 61))
  expect(a.terminate).toHaveBeenCalledOnce()
  expect(first.getByText('Open 7')).toBeTruthy()
  fireEvent.click(second.getByText('Filter'))
  expect(b.latest.kind).toBe('click')
  expect(props.open).not.toHaveBeenCalled()
  act(() => props.views.dispose())
})

it('retires a switched session even when its badge still subscribes to the same reading', async () => {
  const props = fixture()
  const badge = render(<SurfaceBadge {...props} />)
  const section = render(<SurfaceContent {...props} />)
  const pane = within(section.container)
  await pane.findByText('Open 7')
  const [old] = workers
  old.emit(frame(old))
  const late = old.onmessage
  const previous = pane.getByText('Review #42')
  const nextScope = { ...scope, sessionId: 'second' }
  request.mockResolvedValueOnce(reading(1, 17))
  const second = render(<SurfaceBadge {...props} scope={nextScope} />)
  await within(second.container).findByText('2 checks')
  section.rerender(<SurfaceContent {...props} scope={nextScope} />)
  expect(old.terminate).toHaveBeenCalledOnce()
  expect(pane.getByText('Review #17')).toBeTruthy()
  expect(within(badge.container).getByText('2 checks')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
  const fresh = workers[1]
  fresh.emit(frame(fresh, 17))
  late?.({ data: JSON.stringify(frame(old, 42, 2)) })
  fresh.emit(frame(old, 42, 3))
  fireEvent.click(previous)
  expect(props.open).not.toHaveBeenCalled()
  expect(pane.getByText('Filter')).toBeTruthy()
  fireEvent.click(pane.getByText('Review #17'))
  expect(props.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ref: 'read-17' }))
  act(() => props.views.dispose())
})

it('coalesces pending readings without replaying a click or accepting a duplicate frame as its reply', async () => {
  const props = fixture()
  const pane = within(render(<SurfaceContent {...props} />).container)
  await pane.findByText('Open 7')
  const [worker] = workers
  const first = frame(worker)
  worker.emit(first)
  fireEvent.click(pane.getByText('Filter'))
  request.mockResolvedValueOnce(reading(2, 17)).mockResolvedValueOnce(reading(3, 23))
  await act(() => props.views.refresh())
  await act(() => props.views.refresh())
  worker.emit(first)
  expect(worker.postMessage).toHaveBeenCalledTimes(2)
  expect(pane.getByText('Review #23')).toBeTruthy()
  expect(pane.queryByText('Filter')).toBeNull()
  worker.emit({ ...first, frame: 2 })
  expect(worker.latest).toEqual({ kind: 'render', mountId: first.mountId, revision: 3, props: { n: 23 } })
  worker.emit(frame(worker, 23))
  expect(pane.getByText('Filter')).toBeTruthy()
  expect(worker.postMessage).toHaveBeenCalledTimes(3)
  expect(props.open).not.toHaveBeenCalled()
  act(() => props.views.dispose())
})

it.each([
  ['wrong reference', { elements: [{ ...row(42), props: { label: 'Open 42', actionRef: 'read-7' } }], events: [] }],
  ['other slot', { elements: reading(1, 42).header?.elements, events: [] }],
  ['different label', { elements: [{ ...row(42), props: { label: 'Open 7', actionRef: 'read-42' } }], events: [] }],
  [
    'disguised target',
    {
      elements: [
        { ...row(42), children: ['fake'] },
        { id: 'fake', type: 'Text', props: { text: 'Review #7' } }
      ],
      events: []
    }
  ],
  ['mixed button', { events: [{ id: 'pr42', eventId: 1 }] }],
  [
    'duplicate event',
    {
      events: [
        { id: 'filter', eventId: 1 },
        { id: 'other', eventId: 1 }
      ]
    }
  ],
  ['missing event', { events: [] }],
  [
    'dangling event',
    {
      events: [
        { id: 'filter', eventId: 1 },
        { id: 'other', eventId: 2 }
      ]
    }
  ],
  ['malformed tree', { elements: [{ type: 'Stack', id: 'a', children: ['a'], props: {} }], events: [] }],
  ['chat submission', { elements: [{ id: 'filter', type: 'Button', props: { label: 'send', message: 'send' } }] }],
  ['navigation message', { kind: 'select', ref: 'read-42' }],
  ['oversized frame', { elements: [{ id: 'filter', type: 'Button', props: { label: 'x'.repeat(262144) } }] }]
] as const)('retires a %s without publishing partial controls or selecting a target', async (_, change) => {
  const props = fixture()
  const pane = within(render(<SurfaceContent {...props} />).container)
  await pane.findByText('Open 7')
  const [worker] = workers
  worker.emit(frame(worker))
  const filter = pane.getByText('Filter')
  worker.emit({ ...frame(worker, 42, 2), ...change })
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(revoked).toHaveBeenCalledExactlyOnceWith('blob:trial')
  fireEvent.click(filter)
  expect(worker.postMessage).toHaveBeenCalledOnce()
  expect(props.open).not.toHaveBeenCalled()
  expect(pane.queryByText('Filter')).toBeNull()
  fireEvent.click(pane.getByText('Open 7'))
  expect(props.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: 1, ref: 'read-7' }))
  act(() => props.views.dispose())
})

it('bounds a stalled click, recovers with a clean mount and retires the owner on reset and disable', async () => {
  const props = fixture()
  const pane = within(render(<SurfaceContent {...props} />).container)
  await pane.findByText('Open 7')
  const [worker] = workers
  worker.emit(frame(worker))
  const crash = worker.onerror
  vi.useFakeTimers()
  fireEvent.click(pane.getByText('Filter'))
  fireEvent.click(pane.getByText('Filter'))
  expect(worker.postMessage).toHaveBeenCalledTimes(2)
  act(() => {
    vi.advanceTimersByTime(3100)
  })
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(pane.getByText('Open 7')).toBeTruthy()
  request.mockResolvedValueOnce(reading(2, 17))
  await act(() => props.views.refresh())
  const retry = workers[1]
  expect(retry.latest.mountId).not.toBe(worker.latest.mountId)
  retry.emit(frame(retry, 17))
  crash?.()
  expect(pane.getByText('Filter')).toBeTruthy()
  expect(retry.postMessage).toHaveBeenCalledOnce()
  await act(async () => props.views.reset())
  expect(retry.terminate).toHaveBeenCalledOnce()
  expect(pane.getByText('Review #42')).toBeTruthy()
  expect(pane.queryByText('Filter')).toBeNull()
  act(() => props.views.dispose())
  expect(workers[2].terminate).toHaveBeenCalledOnce()
  expect(pane.queryByText('Review #42')).toBeNull()
  expect(props.open).not.toHaveBeenCalled()
})

function composedReading(): OutputFor<'plugin.surface.read'> {
  return {
    ...reading(1, 42),
    summary: {
      elements: [
        { ...row(42), children: ['layout'] },
        { type: 'Stack', id: 'layout', props: { gap: 'xs' }, children: ['title', 'checks'] },
        { type: 'Text', id: 'title', props: { text: 'Review #42', lineClamp: 2 } },
        { type: 'Badge', id: 'checks', props: { label: 'Ready', tone: 'success' } },
        row(7)
      ]
    }
  }
}
const regrouped = [
  { ...row(42), children: ['row'] },
  { id: 'row', type: 'Grid', props: { columns: 2 }, children: ['title', 'nested'] },
  { id: 'title', type: 'Text', props: { text: 'Review #42', lineClamp: 2 } },
  { id: 'nested', type: 'Stack', props: { gap: 'none' }, children: ['checks'] },
  { id: 'checks', type: 'Badge', props: { label: 'Ready', tone: 'success' } }
]

it('restores a complete nested row, then accepts a regrouping with exactly the approved facts', async () => {
  const props = fixture()
  request.mockResolvedValueOnce(composedReading())
  const pane = within(render(<SurfaceContent {...props} />).container)
  await pane.findByText('Open 7')
  const [worker] = workers
  worker.emit(frame(worker))
  expect(pane.getByText('Filter')).toBeTruthy()
  const button = () => pane.getByRole('button', { name: 'Open 42' })
  expect(within(button()).getByText('Ready')).toBeTruthy()
  fireEvent.click(within(button()).getByText('Review #42'))
  expect(props.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ref: 'read-42' }))
  worker.emit({ ...frame(worker, 42, 2), elements: regrouped, events: [] })
  expect(worker.terminate).not.toHaveBeenCalled()
  expect(pane.getAllByRole('button')).toHaveLength(1)
  fireEvent.click(within(button()).getByText('Ready'))
  expect(props.open).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledOnce()
  act(() => props.views.dispose())
})

it.each([
  [
    'out-of-order leaves',
    regrouped.map((node) => (node.id === 'row' ? { ...node, children: ['nested', 'title'] } : node))
  ],
  [
    'a changed status',
    regrouped.map((node) => (node.id === 'checks' ? { ...node, props: { label: 'Ready', tone: 'error' } } : node))
  ],
  [
    'a missing fact',
    regrouped.slice(0, 3).map((node) => (node.id === 'row' ? { ...node, children: ['title'] } : node))
  ],
  [
    'a repeated fact',
    regrouped.map((node) => (node.id === 'nested' ? { ...node, children: ['title', 'checks'] } : node))
  ],
  [
    'a clipped title',
    regrouped.map((node) => (node.id === 'title' ? { ...node, props: { text: 'Review #42', truncate: true } } : node))
  ],
  [
    'a different fact id',
    regrouped.map((node) =>
      node.id === 'nested' ? { ...node, children: ['other'] } : node.id === 'checks' ? { ...node, id: 'other' } : node
    )
  ],
  [
    'a fixed-height wrapper',
    regrouped.map((node) => (node.id === 'nested' ? { ...node, props: { height: 'sm' } } : node))
  ],
  [
    'too many projected nodes',
    [row(42), ...Array.from({ length: 1022 }, (_, i) => ({ id: 's' + i, type: 'Stack', props: {} }))]
  ],
  [
    'too many projected levels',
    [
      ...Array.from({ length: 46 }, (_, i) => ({
        id: 's' + i,
        type: 'Stack',
        props: {},
        children: [i === 45 ? 'pr42' : 's' + (i + 1)]
      })),
      row(42)
    ]
  ]
] as const)('retires the entire frame with %s, keeping the static target', async (_, elements) => {
  const props = fixture()
  request.mockResolvedValueOnce(composedReading())
  const pane = within(render(<SurfaceContent {...props} />).container)
  await pane.findByText('Open 7')
  const [worker] = workers
  worker.emit({ ...frame(worker), elements, events: [] })
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(props.open).not.toHaveBeenCalled()
  fireEvent.click(pane.getByText('Ready'))
  expect(props.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ref: 'read-42' }))
  act(() => props.views.dispose())
})

function formReading(revision = 1, form = 'target'): OutputFor<'plugin.surface.read'> {
  return {
    revision,
    bindings: [{ kind: 'command', slot: 'summary', form, ref: 'save', fields: ['message', 'files', 'note'] }],
    viewProps: { summary: { title: 'Changes' } },
    summary: {
      elements: [
        { type: 'Input', id: 'message', props: { name: 'message', label: 'Message', multiline: true, required: true } },
        {
          type: 'CheckboxGroup',
          id: 'files',
          props: { name: 'files', label: 'Files', options: ['A', 'B', 'C'], defaultValue: ['A', 'B'], required: true }
        },
        { type: 'Input', id: 'note', props: { name: 'note', label: 'Note', defaultValue: 'default' } },
        {
          type: 'Select',
          id: 'other',
          props: { name: 'other', label: 'Other', defaultValue: 'blue', options: ['blue', 'red'] }
        },
        { type: 'Button', id: 'save', props: { label: 'Save', actionRef: 'save' } }
      ]
    }
  }
}

function formFrame(worker: ViewWorker, counter = 1, text = '', files = ['A', 'B']) {
  return {
    mountId: worker.latest.mountId,
    revision: worker.latest.revision,
    frame: counter,
    events: [
      { id: 'message', eventId: counter * 2, value: text },
      { id: 'files', eventId: counter * 2 + 1, value: files }
    ],
    elements: formReading().summary!.elements.slice()
  }
}

async function mountForm(live = true) {
  const props = fixture()
  if (!live) props.views.workers = undefined
  let current = formReading()
  const result = Promise.withResolvers<OutputFor<'plugin.surface.invoke'>>()
  request.mockImplementation(async (name) => {
    if (name === 'plugin.surface.read') return live ? current : { ...current, viewProps: undefined }
    if (name === 'plugin.surface.invoke') return result.promise
    return undefined
  })
  const view = render(<SurfaceContent {...props} />)
  const message = await within(view.container).findByRole<HTMLTextAreaElement>('textbox', { name: /Message/ })
  const save = () => within(view.container).getByRole<HTMLButtonElement>('button', { name: 'Save' })
  const refresh = async (next: typeof current) => {
    current = next
    await act(() => props.views.refresh())
  }
  return {
    props,
    view,
    message,
    save,
    result,
    refresh,
    worker: workers[0],
    invocations: () => request.mock.calls.filter(([name]) => name === 'plugin.surface.invoke')
  }
}

it('reflows drafts and pending commands without a new read, Worker message or submission', async () => {
  const { view, message, save, worker, invocations, result } = await mountForm()
  worker.emit(formFrame(worker))
  message.focus()
  fireEvent.change(message, { target: { value: 'Draft' } })
  worker.emit(formFrame(worker, 2, 'Draft'))
  const resize = (width: number) => {
    const sent = worker.postMessage.mock.calls.length
    const calls = request.mock.calls.length
    view.container.style.width = width + 'px'
    fireEvent(window, new Event('resize'))
    expect(message).toHaveValue('Draft')
    expect(worker.postMessage).toHaveBeenCalledTimes(sent)
    expect(request).toHaveBeenCalledTimes(calls)
  }
  resize(120)
  expect(message).toHaveFocus()
  fireEvent.click(save())
  resize(280)
  expect(save().disabled).toBe(true)
  expect(invocations()).toHaveLength(1)
  await act(async () => result.resolve({ kind: 'command', result: { status: 'failure', message: 'Try again' } }))
  expect(view.getByRole('alert')).toHaveTextContent('Try again')
  expect(message).toHaveValue('Draft')
})

it('keeps composition, focus and the last edit per field across delayed acknowledgements, without server reads', async () => {
  const { message, view, save, worker, invocations } = await mountForm()
  worker.emit(formFrame(worker))
  message.focus()
  fireEvent.compositionStart(message)
  fireEvent.change(message, { target: { value: '中' } })
  fireEvent.change(message, { target: { value: '中文' } })
  fireEvent.change(message, { target: { value: '中文提交' } })
  expect(save().disabled).toBe(true)
  fireEvent.compositionEnd(message)
  fireEvent.click(view.getByRole('checkbox', { name: 'A' }))
  fireEvent.click(view.getByRole('checkbox', { name: 'C' }))
  expect(worker.latest).toMatchObject({ kind: 'change', frame: 1, eventId: 2, value: '中' })
  worker.emit(formFrame(worker, 2, '中'))
  expect(worker.latest).toMatchObject({ kind: 'change', frame: 2, eventId: 4, value: '中文提交' })
  expect(message.value).toBe('中文提交')
  expect(message).toHaveFocus()
  expect(save().disabled).toBe(true)
  worker.emit(formFrame(worker, 3, '中文提交'))
  expect(worker.latest).toMatchObject({ kind: 'change', frame: 3, eventId: 7, value: ['B', 'C'] })
  worker.emit(formFrame(worker, 4, '中文提交', ['B', 'C']))
  expect(request).toHaveBeenCalledOnce()
  expect(save().disabled).toBe(false)
  fireEvent.click(save())
  expect(invocations()[0][1]).toMatchObject({
    form: { id: 'target', values: { message: '中文提交', files: ['B', 'C'], note: 'default' } }
  })
})

it('uses untouched defaults and explicit clears on the static path and locks out duplicate submissions across a refresh', async () => {
  const { view, message, save, invocations, result, refresh } = await mountForm(false)
  expect(save().disabled).toBe(true)
  fireEvent.change(message, { target: { value: 'Hello' } })
  fireEvent.change(view.getByRole('textbox', { name: 'Note' }), { target: { value: '' } })
  fireEvent.compositionStart(message)
  fireEvent.click(save())
  expect(invocations()).toHaveLength(0)
  fireEvent.compositionEnd(message)
  fireEvent.click(save())
  fireEvent.click(save())
  await refresh(formReading(2))
  expect(save().disabled).toBe(true)
  expect(message.disabled).toBe(true)
  expect(invocations()).toHaveLength(1)
  expect(invocations()[0][1].form).toEqual({ id: 'target', values: { message: 'Hello', files: ['A', 'B'], note: '' } })
  await act(async () => result.resolve({ kind: 'command', result: { status: 'failure', message: 'Commit rejected' } }))
  expect(view.getByRole('alert')).toHaveTextContent('Commit rejected')
  expect(message.value).toBe('Hello')
  expect(save().disabled).toBe(false)
})

it('retires Worker handlers on approval expiry without losing a draft, sending twice or clearing another target', async () => {
  const { view, message, worker, save, invocations, result, props, refresh } = await mountForm()
  worker.emit(formFrame(worker))
  fireEvent.change(message, { target: { value: 'Keep' } })
  await act(async () => props.views.reset(true))
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(message.value).toBe('Keep')
  fireEvent.click(save())
  expect(invocations()).toHaveLength(1)
  await refresh({ ...formReading(3, 'other'), viewProps: undefined })
  const next = within(view.container).getByRole<HTMLTextAreaElement>('textbox', { name: /Message/ })
  expect(next.value).toBe('')
  fireEvent.change(next, { target: { value: 'New' } })
  await act(async () => result.resolve({ kind: 'command', result: { status: 'success', message: 'Done' } }))
  expect(next.value).toBe('New')
  expect(view.queryByText('Done')).toBeNull()
})

it.each(['list', 'tab', 'filter'] as const)(
  'keeps the approved field visible when a Worker changes the %s',
  async (change) => {
    const { worker, refresh, view, invocations } = await mountForm()
    worker.emit(formFrame(worker))
    const next = formReading(2)
    const nodes = next.summary!.elements
    nodes.push({ type: 'Text', id: 'extra', props: { text: 'Extra' } })
    if (change === 'list')
      nodes.push({
        type: 'List',
        id: 'list',
        props: { preview: { count: 1, more: 'Expand', less: 'Collapse' } },
        children: ['note', 'extra']
      })
    if (change === 'tab')
      nodes.push(
        { type: 'Tab', id: 'first', props: { label: 'First' }, children: ['note'] },
        { type: 'Tab', id: 'second', props: { label: 'Second' }, children: ['extra'] },
        { type: 'Tabs', id: 'tabs', props: {}, children: ['first', 'second'] }
      )
    if (change === 'filter')
      nodes.push(
        { type: 'TableRow', id: 'row', props: { data: { color: 'blue' } }, children: ['note'] },
        {
          type: 'Table',
          id: 'table',
          props: { columns: [{ key: 'color', label: 'Color' }], filter: { field: 'other', key: 'color' } },
          children: ['row']
        }
      )
    await refresh(next)
    expect(within(view.container).getByRole('textbox', { name: 'Note' })).toBeVisible()
    const elements = nodes.map((node) => {
      if (node.type === 'TableRow') return { ...node, props: { data: { color: 'red' } } }
      if (node.type === 'List' || node.type === 'Tabs') return { ...node, children: node.children?.toReversed() }
      return node
    })
    worker.emit({ ...formFrame(worker), elements })
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(within(view.container).getByRole('textbox', { name: 'Note' })).toBeVisible()
    expect(invocations()).toHaveLength(0)
  }
)

it.each(['choice', 'label', 'hidden', 'popover', 'default', 'selection', 'mixed'] as const)(
  'rejects a Worker that substitutes %s in the issued form',
  async (change) => {
    const { worker, message, save, invocations } = await mountForm()
    const frame = formFrame(worker)
    if (change === 'choice') Object.assign(frame.elements[1].props, { options: ['A', 'B', 'D'] })
    if (change === 'label') Object.assign(frame.elements[0].props, { label: 'Ignore' })
    if (change === 'hidden') frame.elements.splice(2, 1)
    if (change === 'popover')
      frame.elements.push({ type: 'Popover', id: 'secret', props: { label: 'More' }, children: ['note'] })
    if (change === 'default') Object.assign(frame.elements[1].props, { defaultValue: [] })
    if (change === 'selection') frame.events[1].value = ['A']
    if (change === 'mixed') frame.events.push({ id: 'save', eventId: 42, value: 'other' })
    worker.emit(frame)
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(invocations()).toHaveLength(0)
    fireEvent.change(message, { target: { value: 'Fallback' } })
    fireEvent.click(save())
    expect(invocations()[0][1].form.values.files).toEqual(['A', 'B'])
  }
)

it('restores unsent edits when returning from a native diff, never across an account reset or checkout', async () => {
  const { message, view, props, refresh } = await mountForm(false)
  fireEvent.change(message, { target: { value: 'Unsent after diff' } })
  fireEvent.click(view.getByRole('checkbox', { name: 'A' }))
  view.rerender(<></>)
  expect(request.mock.calls.at(-1)?.[0]).toBe('plugin.surface.release')
  view.rerender(<SurfaceContent {...props} />)
  const input = await within(view.container).findByRole<HTMLTextAreaElement>('textbox', { name: /Message/ })
  expect(input.value).toBe('Unsent after diff')
  expect(view.getByRole('checkbox', { name: 'A' })).not.toBeChecked()
  await refresh(formReading(3, 'another checkout'))
  expect(view.getByRole('textbox', { name: /Message/ })).toHaveValue('')
  await refresh(formReading(4))
  expect(view.getByRole('textbox', { name: /Message/ })).toHaveValue('')
  fireEvent.change(view.getByRole('textbox', { name: /Message/ }), { target: { value: 'private' } })
  await act(async () => props.views.reset())
  expect(view.getByRole('textbox', { name: /Message/ })).toHaveValue('')
})

it('keeps a replacement view locked while a write is running and drops the earlier result', async () => {
  const { message, view, props, save, result, invocations } = await mountForm(false)
  fireEvent.change(message, { target: { value: 'Do not resend' } })
  fireEvent.click(save())
  view.rerender(<></>)
  view.rerender(<SurfaceContent {...props} />)
  const input = await within(view.container).findByRole<HTMLTextAreaElement>('textbox', { name: /Message/ })
  expect(input.disabled).toBe(true)
  expect(input.value).toBe('')
  fireEvent.click(save())
  await act(async () => result.resolve({ kind: 'command', result: { status: 'failure', message: 'late' } }))
  expect(view.queryByText('late')).toBeNull()
  expect(invocations()).toHaveLength(1)
  expect(input.disabled).toBe(false)
})

it('reconciles an ambiguous write before enabling the next gesture and keeps a failed reading inert', async () => {
  const { view, message, save, invocations, result, refresh } = await mountForm(false)
  fireEvent.change(message, { target: { value: 'Check before retry' } })
  fireEvent.click(save())
  const gate = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockReturnValueOnce(gate.promise)
  await act(async () => result.resolve({ kind: 'command', result: { status: 'unknown', message: 'Disconnected' } }))
  expect(request.mock.calls.at(-1)?.[0]).toBe('plugin.surface.read')
  expect(save()).toBeDisabled()
  fireEvent.click(save())
  await act(async () => gate.reject(new Error('Disconnected')))
  expect(view.getByRole('alert')).toBeVisible()
  expect(save()).toBeDisabled()
  expect(message).toBeDisabled()
  await refresh(formReading(2))
  expect(message.value).toBe('Check before retry')
  expect(save()).toBeEnabled()
  expect(invocations()).toHaveLength(1)
})

it('notifies the window when reconciling an unknown result removes the entire form', async () => {
  const { view, props, message, save, result, invocations } = await mountForm(false)
  fireEvent.change(message, { target: { value: 'Last remaining file' } })
  fireEvent.click(save())
  const first = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  const latest = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise)
  await act(async () => result.resolve({ kind: 'command', result: { status: 'unknown', message: 'Disconnected' } }))
  act(() => props.views.invalidate())
  await act(async () => first.reject(new Error('Superseded')))
  expect(save()).toBeDisabled()
  expect(notify).not.toHaveBeenCalled()
  await act(async () => latest.resolve({ revision: 2, bindings: [] }))
  expect(view.queryByRole('textbox')).toBeNull()
  expect(notify).toHaveBeenCalledExactlyOnceWith({ level: 'error', title: expect.any(String) })
  expect(invocations()).toHaveLength(1)
})

it('disables an oversized submission until its values fit the wire contract again', async () => {
  const { message, save } = await mountForm(false)
  fireEvent.change(message, { target: { value: 'x'.repeat(16385) } })
  expect(save()).toBeDisabled()
  fireEvent.change(message, { target: { value: 'x'.repeat(16384) } })
  expect(save()).toBeEnabled()
})

it('keeps the live document when another slot unmounts while its replacement is loading', async () => {
  const { props, worker, message, save } = await mountForm()
  worker.emit(formFrame(worker))
  const gate = Promise.withResolvers<OutputFor<'plugin.surface.read'>>()
  request.mockReturnValue(gate.promise)
  const badge = render(<SurfaceBadge {...props} />)
  await act(async () => {})
  fireEvent.change(message, { target: { value: 'A' } })
  worker.emit(formFrame(worker, 2, 'A'))
  expect(save()).toBeEnabled()
  await act(async () => badge.unmount())
  expect(worker.latest.kind).toBe('change')
  expect(save()).toBeEnabled()
  await act(async () => gate.resolve(formReading(2)))
  expect(worker.latest).toMatchObject({ kind: 'render', revision: 2, form: { values: { message: 'A' } } })
})
