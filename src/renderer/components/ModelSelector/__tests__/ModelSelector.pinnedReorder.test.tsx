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
const models = ['A', 'B', 'C', 'E', 'D'].map((name) => ({
  id: 'openai::' + name,
  providerId: 'openai',
  name,
  capabilities: [],
  isEnabled: true
}))
const pinIdByEntityId = new Map(models.map(({ id, name }) => [id, 'pin-' + name]))
let pinStatus: { isMutating?: boolean; isRefreshing?: boolean }
let pinnedIds: string[]
const reorderPin = vi.fn()
const onSelect = vi.fn()
const onOpenChange = vi.fn()
const row = (name: string) => screen.getByTestId('model-selector-item-openai::' + name)
const order = () => screen.getAllByRole('option').map((option) => option.getAttribute('data-testid')?.split('::')[1])
function show(showPinnedModels = true, withTags = false) {
  const selector = () => (
    <ModelSelector
      open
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
  return () => rerender(selector())
}

beforeEach(() => {
  pinStatus = {}
  vi.clearAllMocks()
  MockUseCacheUtils.resetMocks()
  const getRect = Element.prototype.getBoundingClientRect
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.classList.contains('dynamic-virtual-list') ? new DOMRect(0, 0, 400, 320) : getRect.call(this)
  })
  pinnedIds = models.slice(0, 3).map((model) => model.id)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-index') ? 36 : 320
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
})
afterEach(() => vi.restoreAllMocks())

it.each([
  ['C', 'A', 'before', 'CABDE'],
  ['A', 'C', 'after', 'BCADE']
] as const)('moves %s relative to %s without selecting or closing', async (source, target, side, expected) => {
  show()
  await screen.findByRole('listbox')
  expect(order()).toEqual([...'ABCDE'])
  await expect(startRowDrag('pinned:openai::D')).rejects.toThrow('No drag-and-drop row')
  await dragRow({ source: 'pinned:openai::' + source, target: 'pinned:openai::' + target, side })
  fireEvent.click(row(source))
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
  expect(row('C')).toBe(dropped)
  expect(source).toHaveFocus()
  expect(fireEvent.keyDown(source, { code: 'Space', key: ' ' })).toBe(true)
  expect(document.querySelector('[data-dnd-overlay]')).toBeEmptyDOMElement()
  expect(reorderPin).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve())
  pinStatus = {}
  refresh()
  expect(row('C')).toBe(dropped)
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
  expect(row('A')).toBeVisible()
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
