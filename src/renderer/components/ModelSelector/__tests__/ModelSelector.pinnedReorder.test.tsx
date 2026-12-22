import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { cancelRowDrag, dragRow, dropRow, hoverRow, startRowDrag } from '@test-mocks/dndDriver'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as UI from '@cherrystudio/ui'
import type * as IconLibrary from '@cherrystudio/ui/icons'
import { toast } from '@renderer/services/toast'

import { ModelSelector } from '../ModelSelector'

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const ui = await importOriginal<typeof UI>()
  const { withManagerProbe } = await import('@test-mocks/dndDriver')
  return { ...ui, DragDropRoot: withManagerProbe(ui.DragDropRoot) }
})
vi.mock('@cherrystudio/ui/icons', async (importOriginal) => ({
  ...(await importOriginal<typeof IconLibrary>()),
  useIcon: () => undefined
}))
vi.mock('@renderer/hooks/useModel', () => ({ useModels: () => ({ models, refetch: vi.fn() }) }))
vi.mock('@renderer/hooks/useProvider', () => ({ useProviders: () => ({ providers, refetch: vi.fn() }) }))
vi.mock('@renderer/hooks/usePins', () => ({
  usePins: () => ({ ...pinStatus, pinnedIds, pinIdByEntityId, reorderPin, refetch: vi.fn() })
}))

const providers = [{ id: 'openai', name: 'OpenAI', settings: {}, isEnabled: true }]
const defaultModels = ['A', 'B', 'C', 'E', 'D'].map((name) => ({
  id: 'openai::' + name,
  providerId: 'openai',
  name,
  capabilities: [],
  isEnabled: true
}))
let models = defaultModels
let pinIdByEntityId: Map<string, string>
let pinStatus: { isMutating?: boolean; isRefreshing?: boolean }
let pinnedIds: string[]
const reorderPin = vi.fn()
const onSelect = vi.fn()
const onOpenChange = vi.fn()
const pinnedRow = (name: string) => screen.getByTestId('model-selector-item-openai::' + name + '_pinned')
const providerRow = (name: string) => screen.getByTestId('model-selector-item-openai::' + name)
const row = (name: string) =>
  screen.queryByTestId('model-selector-item-openai::' + name + '_pinned') ?? providerRow(name)
const order = () => {
  const seen = new Set<string>()
  return screen
    .getAllByRole('option')
    .map((option) =>
      option
        .getAttribute('data-testid')
        ?.split('::')[1]
        ?.replace(/_pinned$/, '')
    )
    .filter((name): name is string => Boolean(name && !seen.has(name) && seen.add(name)))
}
function show(showPinnedModels = true, withTags = false, mountStrategy?: 'lazy-keep') {
  const selector = (open = true) => (
    <ModelSelector
      open={open}
      mountStrategy={mountStrategy}
      allowPresentationSwitch
      onOpenChange={onOpenChange}
      multiple={false}
      trigger={<button type="button">Models</button>}
      onSelect={onSelect}
      showPinnedModels={showPinnedModels}
      composition={
        withTags
          ? { getModelPresentation: (model) => ({ tags: ['A', 'C'].includes(model.name) ? ['free'] : [] }) }
          : undefined
      }
    />
  )
  const { rerender } = render(selector())
  return (open = true) => rerender(selector(open))
}

beforeEach(() => {
  models = defaultModels
  pinIdByEntityId = new Map(models.map(({ id, name }) => [id, 'pin-' + name]))
  reorderPin.mockImplementation(async (source: string, { before, after }: { before?: string; after?: string }) => {
    const next = pinnedIds.filter((id) => id !== source)
    const index = next.findIndex((id) => pinIdByEntityId.get(id) === (before ?? after))
    next.splice(before ? index : index + 1, 0, source)
    pinnedIds = next
  })
  pinStatus = {}
  vi.clearAllMocks()
  MockUseCacheUtils.resetMocks()
  const getRect = Element.prototype.getBoundingClientRect
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    // jsdom does not apply dnd-kit's CSS translation to the pointer overlay.
    if (this instanceof HTMLElement && this.hasAttribute('data-dnd-overlay')) {
      const y = parseFloat(this.style.getPropertyValue('--dnd-translate').split(' ')[1]) || 0
      const top = parseFloat(this.style.getPropertyValue('--dnd-top')) || 36
      return new DOMRect(0, top + y, 320, 36)
    }
    const index = this.closest('[data-index]')?.getAttribute('data-index')
    if (index)
      return new DOMRect(0, Number(index) * 36 - (this.closest('.dynamic-virtual-list')?.scrollTop ?? 0), 320, 36)
    return this.classList.contains('dynamic-virtual-list') || this.querySelector('[data-index]')
      ? new DOMRect(0, 0, 400, 320)
      : getRect.call(this)
  })
  pinnedIds = models.slice(0, 3).map((model) => model.id)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-index') ? 36 : 320
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
})
afterEach(() => vi.restoreAllMocks())

async function showLongList() {
  models = Array.from({ length: 30 }, (_, i) => ({ ...defaultModels[0], id: 'openai::m' + i, name: 'm' + i }))
  pinnedIds = models.map(({ id }) => id)
  pinIdByEntityId = new Map(models.map(({ id, name }) => [id, 'pin-' + name]))
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(62 * 36)
  show()
  const list = await screen.findByRole('listbox')
  const scroller = list.querySelector<HTMLElement>('.dynamic-virtual-list')!
  scroller.style.overflow = 'auto'
  scroller.scrollTo = (options?: ScrollToOptions | number) => {
    if (typeof options === 'number' || options?.top === undefined || options.top === scroller.scrollTop) return
    scroller.scrollTop = options.top
    fireEvent.scroll(scroller)
  }
  return scroller
}

it('steps beyond the mounted pins and drops after the last favorite', async () => {
  const scroller = await showLongList()
  expect(screen.queryByTestId('model-selector-item-openai::m29_pinned')).toBeNull()
  await startRowDrag('pinned:openai::m0')
  for (let i = 0; i < 30; i++) fireEvent.keyDown(document, { key: 'ArrowDown', code: 'ArrowDown' })
  const offset = scroller.scrollTop
  await dropRow()
  expect(offset).toBeGreaterThan(0)
  expect(reorderPin).toHaveBeenCalledExactlyOnceWith('openai::m0', { after: 'pin-m29' })
})

it('keeps a scrolled favorite in view on keyboard pickup', async () => {
  const scroller = await showLongList()
  scroller.scrollTo({ top: 400 })
  await screen.findByTestId('model-selector-item-openai::m15_pinned')
  await startRowDrag('pinned:openai::m15')
  const offset = scroller.scrollTop
  for (let i = 0; i < 15; i++) fireEvent.keyDown(document, { key: 'ArrowUp', code: 'ArrowUp' })
  await dropRow()
  expect(offset).toBeGreaterThan(0)
  expect(reorderPin).toHaveBeenCalledExactlyOnceWith('openai::m15', { before: 'pin-m0' })
})

it('drops a scrolled favorite in place without stepping', async () => {
  const scroller = await showLongList()
  installDndDomStubs()
  scroller.scrollTo({ top: 200 })
  const activator = () => row('m12').closest<HTMLElement>('[tabindex="0"]')
  await waitFor(() => expect(activator()).toBeInTheDocument())
  const source = activator()!
  source.focus()
  expect(source).toHaveFocus()
  fireEvent.keyDown(source, { code: 'Space', key: ' ' })
  await waitFor(() => expect(document.querySelector('[data-dnd-overlay]')).toHaveTextContent('m12'))
  expect(scroller.scrollTop).toBeGreaterThan(0)
  // Let dnd-kit's delayed scroll collision check run before dropping in place.
  fireEvent.scroll(scroller)
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 80)))
  expect(fireEvent.keyDown(document, { code: 'Space', key: ' ' })).toBe(false)
  expect(reorderPin).not.toHaveBeenCalled()
})

it('uses the last keyboard step on immediate drop', async () => {
  show()
  await screen.findByRole('listbox')
  await startRowDrag('pinned:openai::A')
  act(() => {
    fireEvent.keyDown(document, { code: 'ArrowDown', key: 'ArrowDown' })
    fireEvent.keyDown(document, { code: 'Space', key: ' ' })
  })
  expect(reorderPin).toHaveBeenCalledExactlyOnceWith('openai::A', { after: 'pin-B' })
})

it('releases Tab when a retained picker closes mid-drag and can drag again on reopen', async () => {
  const refresh = show(true, false, 'lazy-keep')
  await screen.findByRole('listbox')
  await startRowDrag('pinned:openai::A')
  fireEvent.keyDown(document, { code: 'ArrowDown', key: 'ArrowDown' })
  refresh(false)
  const released = fireEvent.keyDown(document, { code: 'Tab', key: 'Tab' })
  expect(released).toBe(true)
  expect(reorderPin).not.toHaveBeenCalled()
  refresh(true)
  await screen.findByRole('listbox')
  await startRowDrag('pinned:openai::A')
  fireEvent.keyDown(document, { code: 'ArrowDown', key: 'ArrowDown' })
  await dropRow()
  expect(reorderPin).toHaveBeenCalledExactlyOnceWith('openai::A', { after: 'pin-B' })
})

it('does not reorder when keyboard steps return to the source', async () => {
  show()
  await screen.findByRole('listbox')
  await startRowDrag('pinned:openai::B')
  fireEvent.keyDown(document, { code: 'ArrowDown', key: 'ArrowDown' })
  fireEvent.keyDown(document, { code: 'ArrowUp', key: 'ArrowUp' })
  await dropRow()
  expect(reorderPin).not.toHaveBeenCalled()
})

it('selects immediately after keyboard cancellation', async () => {
  show()
  await screen.findByRole('listbox')
  await startRowDrag('pinned:openai::A')
  await cancelRowDrag()
  fireEvent.click(row('B'))
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai::B' }))
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

it('suppresses just the trailing click after a pointer drop', async () => {
  installDndDomStubs()
  show()
  await screen.findByRole('listbox')
  const pointer = { pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 10, clientY: 54 }
  fireEvent.pointerDown(row('A'), pointer)
  fireEvent.pointerMove(document, { ...pointer, clientY: 132 })
  await waitFor(() => expect(document.querySelector('[data-dnd-overlay]')).toHaveTextContent('A'))
  fireEvent.pointerMove(document, { ...pointer, clientY: 133 })
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  fireEvent.pointerUp(document, { ...pointer, buttons: 0, clientY: 132 })
  fireEvent.click(row('A'))
  expect(reorderPin).toHaveBeenCalledExactlyOnceWith('openai::A', { after: 'pin-C' })
  expect(onSelect).not.toHaveBeenCalled()
  expect(onOpenChange).not.toHaveBeenCalledWith(false)
  fireEvent.click(row('B'))
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai::B' }))
})

it.each([
  ['C', 'A', 'before', 'CABDE'],
  ['A', 'C', 'after', 'BCADE']
] as const)('moves %s relative to %s without selecting or closing', async (source, target, side, expected) => {
  show()
  await screen.findByRole('listbox')
  expect(order()).toEqual([...'ABCDE'])
  await expect(startRowDrag('pinned:openai::D')).rejects.toThrow('No drag-and-drop row')
  await dragRow({ source: 'pinned:openai::' + source, target: 'pinned:openai::' + target, side })
  expect(order()).toEqual([...expected])
  expect(reorderPin).toHaveBeenCalledExactlyOnceWith('openai::' + source, { [side]: 'pin-' + target })
  expect(onSelect).not.toHaveBeenCalled()
  expect(onOpenChange).not.toHaveBeenCalledWith(false)
})

it.each(['popover', 'dialog'] as const)('cancels with Escape without dismissing the %s', async (mode) => {
  MockUseCacheUtils.setPersistCacheValue('ui.model_selector.presentation', mode)
  show()
  await screen.findByRole('listbox')
  await startRowDrag('pinned:openai::A')
  if (mode === 'dialog')
    expect(screen.getByRole('dialog')).toContainElement(document.querySelector('[data-dnd-overlay]'))
  await cancelRowDrag()
  expect(onOpenChange).not.toHaveBeenCalledWith(false)
  expect(reorderPin).not.toHaveBeenCalled()
  expect(order()).toEqual([...'ABCDE'])
})

it('keeps the dropped row focused and blocks another drag while the write is pending', async () => {
  const pending = Promise.withResolvers<void>()
  reorderPin.mockReturnValueOnce(pending.promise)
  const refresh = show()
  await screen.findByRole('listbox')
  // Let the selector finish its deferred search focus before picking up the row.
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  await startRowDrag('pinned:openai::C')
  const source = document.activeElement!
  expect(source).not.toBe(document.body)
  expect(source).toContainElement(row('C'))
  await hoverRow('pinned:openai::A', 'before')
  await dropRow()
  expect(order()).toEqual([...'CABDE'])
  const dropped = row('C')
  pinStatus = { isMutating: true }
  refresh()
  expect(pinnedRow('C')).toBe(dropped)
  expect(source).toHaveFocus()
  expect(fireEvent.keyDown(source, { code: 'Space', key: ' ' })).toBe(true)
  expect(document.querySelector('[data-dnd-overlay]')).toBeEmptyDOMElement()
  expect(reorderPin).toHaveBeenCalledTimes(1)
  pinnedIds = ['openai::C', 'openai::A', 'openai::B']
  await act(async () => pending.resolve())
  pinStatus = {}
  refresh()
  expect(pinnedRow('C')).toBe(dropped)
  expect(source).toHaveFocus()
})

it('keeps a keyboard drag cancellable across a pin refresh', async () => {
  const refresh = show()
  await screen.findByRole('listbox')
  await startRowDrag('pinned:openai::A')
  const source = row('A')
  pinStatus = { isRefreshing: true }
  refresh()
  const refreshed = row('A')
  await cancelRowDrag()
  expect(refreshed).toBe(source)
  expect(onOpenChange).not.toHaveBeenCalledWith(false)
  expect(reorderPin).not.toHaveBeenCalled()
  expect(document.querySelector('[data-dnd-overlay]')).toBeEmptyDOMElement()
})

it('closes details without replacing the source or other visible options during a drag', async () => {
  show()
  await screen.findByRole('listbox')
  const source = row('A')
  const other = row('D')
  const trigger = other.closest('[data-model-selector-row]')!
  fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
  await waitFor(() => expect(trigger).toHaveAttribute('data-state', 'open'), { timeout: 2500 })
  await startRowDrag('pinned:openai::A')
  const draggingSource = row('A')
  const draggingOther = row('D')
  const draggingState = trigger.getAttribute('data-state')
  await cancelRowDrag()
  expect(draggingSource).toBe(source)
  expect(draggingOther).toBe(other)
  expect(draggingState).toBe('closed')
  expect(row('A')).toBe(source)
  expect(row('D')).toBe(other)
  expect(trigger).toHaveAttribute('data-state', 'closed')
})

it('restores the original order and reports a failed write', async () => {
  const pending = Promise.withResolvers<void>()
  reorderPin.mockReturnValueOnce(pending.promise)
  const error = vi.spyOn(toast, 'error').mockReturnValue('error')
  show()
  await screen.findByRole('listbox')
  await dragRow({ source: 'pinned:openai::C', target: 'pinned:openai::A', side: 'before' })
  expect(order()).toEqual([...'CABDE'])
  await act(async () => pending.reject(new Error('failed')))
  expect(order()).toEqual([...'ABCDE'])
  expect(error).toHaveBeenCalledTimes(1)
})

it.each([0, 1, 3])(
  'does not register a drag when the section is empty, single or disabled (%i pins)',
  async (count) => {
    pinnedIds = pinnedIds.slice(0, count)
    show(count !== 3)
    await screen.findByTestId('model-selector-item-openai::A')
    await expect(startRowDrag('pinned:openai::A')).rejects.toThrow('No drag-and-drop row')
  }
)
it('removes drag targets during search', async () => {
  show()
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'openai::A' } })
  await waitFor(() => expect(screen.queryByTestId('model-selector-item-openai::B')).toBeNull())
  expect(providerRow('A')).toBeVisible()
  await expect(startRowDrag('pinned:openai::A')).rejects.toThrow('No drag-and-drop row')
})

it('moves two tag matches around a hidden pin without changing provider order', async () => {
  show(true, true)
  fireEvent.click(await screen.findByTestId('model-selector-filter-toggle'))
  const tag = screen.getByTestId('model-selector-filter-tags').querySelector('[aria-pressed]')!
  fireEvent.click(tag)
  expect(order()).toEqual(['A', 'C'])
  await dragRow({ source: 'pinned:openai::C', target: 'pinned:openai::A', side: 'before' })
  expect(order()).toEqual(['C', 'A'])
  fireEvent.click(tag)
  expect(order()).toEqual([...'CABDE'])
})
