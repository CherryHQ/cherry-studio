import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as IconLibrary from '@cherrystudio/ui/icons'
import type { UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { ModelSelector } from '../ModelSelector'
import type { FlatListItem, ModelSelectorModelItem, UseModelSelectorDataOptions } from '../types'

const mockControls = vi.hoisted(() => ({
  dynamicPins: false,
  includeProviderHeader: false,
  pinnedIds: [] as UniqueModelId[],
  extraTailCount: 0,
  listeners: new Set<() => void>(),
  notify() {
    this.listeners.forEach((listener) => listener())
  },
  reset() {
    this.dynamicPins = false
    this.includeProviderHeader = false
    this.pinnedIds = []
    this.extraTailCount = 0
    this.listeners.clear()
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@data/hooks/useCache', async (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui/icons', async (importOriginal) => ({
  ...(await importOriginal<typeof IconLibrary>()),
  useIcon: () => undefined
}))
vi.mock('../useModelSelectorData', () => ({
  useModelSelectorData: ({ selectedModelIds = [], searchText }: UseModelSelectorDataOptions) => {
    const [, setTick] = useState(0)
    useEffect(() => {
      const trigger = () => setTick((n) => n + 1)
      mockControls.listeners.add(trigger)
      return () => {
        mockControls.listeners.delete(trigger)
      }
    }, [])
    const normalizedSearch = searchText.trim().toLowerCase()
    const pinnedSet = new Set(mockControls.pinnedIds)
    const baseItems = mockControls.dynamicPins
      ? items.map((item) => ({ ...item, isPinned: pinnedSet.has(item.modelId) }))
      : items
    const extraItems: ModelSelectorModelItem[] = Array.from({ length: mockControls.extraTailCount }, (_, idx) => {
      const id = `openai::extra-${idx}` as UniqueModelId
      return {
        ...items[0],
        key: `provider:${id}`,
        modelId: id,
        modelIdentifier: `extra-${idx}`,
        model: { ...items[0].model, id, name: `Extra ${idx}` }
      }
    })
    const allProviderItems = [...baseItems, ...extraItems].filter((item) =>
      normalizedSearch
        ? item.model.name.toLowerCase().includes(normalizedSearch) ||
          item.modelId.toLowerCase().includes(normalizedSearch)
        : true
    )
    const pinnedSection: FlatListItem[] =
      normalizedSearch.length === 0 && mockControls.dynamicPins && mockControls.pinnedIds.length > 0
        ? [
            { key: 'pinned-group', type: 'group', groupKind: 'pinned' },
            ...mockControls.pinnedIds.flatMap((id) => {
              const found = baseItems.find((item) => item.modelId === id)
              return found ? [{ ...found, key: `pinned:${id}`, groupKind: 'pinned' as const, isPinned: true }] : []
            })
          ]
        : []
    const providerSection: FlatListItem[] =
      mockControls.includeProviderHeader && allProviderItems.length > 0
        ? [{ key: 'provider-openai', type: 'group', groupKind: 'provider', provider }, ...allProviderItems]
        : allProviderItems
    const listItems: FlatListItem[] = [...pinnedSection, ...providerSection]
    const modelItems = listItems.filter((item): item is ModelSelectorModelItem => item.type === 'model')
    return {
      availableTags: [],
      getModelPresentation: () => ({ tags: [] }),
      isLoading: false,
      isPinActionDisabled: false,
      canReorderPinned: false,
      reorderPinnedModel: vi.fn(),
      listItems,
      modelItems,
      navigableItems: modelItems,
      pinnedIds: mockControls.pinnedIds,
      refetchModels: async () => {},
      refetchPinnedModels: async () => {},
      refetchProviders: async () => {},
      resetTags: () => {},
      resolvedSelectedModelIds: selectedModelIds,
      selectableModelsById: new Map(baseItems.map((item) => [item.modelId, item.model])),
      selectedTags: [],
      sortedProviders: [provider],
      tagSelection: {},
      togglePin: async (modelId: UniqueModelId) => {
        if (!mockControls.dynamicPins) return
        mockControls.pinnedIds = mockControls.pinnedIds.includes(modelId)
          ? mockControls.pinnedIds.filter((id) => id !== modelId)
          : [...mockControls.pinnedIds, modelId]
        mockControls.notify()
      },
      toggleTag: () => {},
      visibleSelectedModelIdSet: new Set(selectedModelIds)
    }
  }
}))

const provider: Provider = {
  id: 'openai',
  name: 'OpenAI',
  apiKeys: [],
  authType: 'api-key',
  reportsActualCost: false,
  settings: {},
  isEnabled: true
}
const items: ModelSelectorModelItem[] = Array.from({ length: 50 }, (_, index) => {
  const id = `openai::model-${index}` as UniqueModelId
  return {
    key: `provider:${id}`,
    type: 'model',
    groupKind: 'provider',
    provider,
    modelId: id,
    modelIdentifier: `model-${index}`,
    isPinned: false,
    showIdentifier: false,
    model: {
      id,
      providerId: provider.id,
      name: `Model ${index}`,
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
  }
})
const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')

let viewportHeight: number

beforeEach(() => {
  viewportHeight = 200
  vi.useFakeTimers({ shouldAdvanceTime: true })
  MockCacheUtils.resetMocks()
  // Supply browser geometry while retaining the real portal and virtualizer lifecycles.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-index') ? 36 : viewportHeight
  })
  const getRect = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('dynamic-virtual-list') ? new DOMRect(0, 0, 400, viewportHeight) : getRect.call(this)
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => viewportHeight)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2200)
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: function (this: HTMLElement, options: ScrollToOptions) {
      if (this.scrollTop === (options.top ?? 0)) return
      this.scrollTop = options.top ?? 0
      fireEvent.scroll(this)
    }
  })
})

afterEach(async () => {
  cleanup()
  Reflect.deleteProperty(document, 'elementFromPoint')
  // Flush the virtualizer scroll debounce before the DOM environment is torn down.
  await act(() => vi.runOnlyPendingTimersAsync())
  mockControls.reset()
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
})

// The shell mounts its portal after the selector's initial layout effect.
it.each(['destroy', 'lazy-keep'] as const)('reveals the current model on opening a %s list', async (mountStrategy) => {
  const view = (open: boolean, index: number) => (
    <ModelSelector
      open={open}
      multiple={false}
      value={items[index].model}
      mountStrategy={mountStrategy}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  const { rerender } = render(view(false, 40))
  const viewport = () => document.querySelector('.dynamic-virtual-list') as HTMLElement
  rerender(view(true, 40))
  await waitFor(() => expect(viewport()?.scrollTop).toBeGreaterThan(1200))
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Model 40')

  rerender(view(false, 20))
  rerender(view(true, 20))
  await waitFor(() => {
    expect(viewport()?.scrollTop).toBeGreaterThan(500)
    expect(viewport()?.scrollTop).toBeLessThan(1000)
  })
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Model 20')
})

async function openHoveredList() {
  const onSelect = vi.fn()
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      mountStrategy="lazy-keep"
      trigger={<button type="button">Choose model</button>}
      onSelect={onSelect}
    />
  )
  const first = await screen.findByText('Model 1')
  await act(() => vi.advanceTimersByTimeAsync(200))
  const viewport = document.querySelector('.dynamic-virtual-list') as HTMLElement
  const pointer = { clientX: 80, clientY: 54 }
  const activeOption = () =>
    document.getElementById(document.querySelector('[aria-activedescendant]')!.getAttribute('aria-activedescendant')!)
  fireEvent.mouseEnter(first, pointer)
  expect(activeOption()).toHaveTextContent(/Model 1$/)

  // JSDOM has no hit testing. Keep the pointer fixed as real virtual rows move beneath it.
  const hitTest = vi.fn((x: number, y: number): Element | null =>
    x === pointer.clientX && y === pointer.clientY
      ? screen.queryByText(`Model ${Math.floor((viewport.scrollTop + y) / 36)}`)
      : null
  )
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hitTest })
  const scrollAway = (top = 720) => {
    fireEvent.wheel(viewport, { ...pointer, deltaY: top })
    viewport.scrollTo({ top })
  }
  const enter = () => fireEvent.keyDown(window, { key: 'Enter' })
  return { activeOption, enter, hitTest, onSelect, scrollAway, viewport }
}

it('tracks the visible model under a stationary pointer once scrolling settles', async () => {
  const { activeOption, enter, onSelect, scrollAway } = await openHoveredList()
  scrollAway()
  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent('Model 21')
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[21].model)
})

it('selects the visible model even when Enter precedes scroll idle', async () => {
  const { enter, onSelect, scrollAway } = await openHoveredList()
  scrollAway()
  await act(() => vi.advanceTimersByTimeAsync(50))
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[21].model)
})

async function scrollToRowGap() {
  const list = await openHoveredList()
  // At y=54, scrolling 19px puts the pointer 1px into Model 2's outer padding.
  const next = screen.getByText('Model 2')
  const gap = next.closest('[data-model-selector-row]')!.parentElement!
  list.hitTest.mockReturnValue(gap)
  list.scrollAway(19)
  return { ...list, gap, next }
}

it('confirms the visible active model when Enter is pressed over a row gap during scrolling', async () => {
  const { enter, onSelect } = await scrollToRowGap()
  await act(() => vi.advanceTimersByTimeAsync(50))
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[1].model)
})

it('keeps focus in a row gap after scrolling settles until the pointer enters the next row', async () => {
  const { activeOption, gap, next } = await scrollToRowGap()
  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent(/Model 1$/)
  fireEvent.mouseOut(gap, { relatedTarget: next })
  expect(activeOption()).toHaveTextContent(/Model 2$/)
})

it('reveals an off-screen active model before confirming when the pointer misses all options', async () => {
  const { activeOption, enter, hitTest, onSelect, scrollAway, viewport } = await openHoveredList()
  hitTest.mockReturnValue(viewport)
  scrollAway()
  await act(() => vi.advanceTimersByTimeAsync(150))
  enter()
  expect(onSelect).not.toHaveBeenCalled()
  expect(viewport.scrollTop).toBeLessThanOrEqual(36)
  expect(activeOption()).toHaveTextContent(/Model 1$/)
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[1].model)
})

it('keeps the keyboard target when PageDown scrolls beneath a stationary pointer', async () => {
  const { activeOption, enter, onSelect, viewport } = await openHoveredList()
  fireEvent.keyDown(window, { key: 'PageDown' })
  await act(() => vi.advanceTimersByTimeAsync(250))
  expect(viewport.scrollTop).toBeGreaterThan(200)
  expect(activeOption()).toHaveTextContent('Model 13')
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[13].model)
})

it('confirms a hovered model without scrolling', async () => {
  const { enter, onSelect } = await openHoveredList()
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[1].model)
})

it('preserves scroll position and keeps the row visible when pinning and unpinning from a provider group', async () => {
  mockControls.dynamicPins = true
  mockControls.includeProviderHeader = true
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  const viewport = await waitFor(() => document.querySelector('.dynamic-virtual-list') as HTMLElement)
  await act(() => vi.advanceTimersByTimeAsync(150))

  // Scroll down so Model 25 is visible inside the viewport beneath the provider group header.
  const initialTop = 26 * 36
  viewport.scrollTo({ top: initialTop })
  await act(() => vi.advanceTimersByTimeAsync(200))
  const rowEl = await waitFor(() => {
    const el = viewport.querySelector<HTMLElement>('[data-model-selector-item-key="provider:openai::model-25"]')
    expect(el).not.toBeNull()
    return el!
  })
  const virtualItemBefore = rowEl.closest<HTMLElement>('[data-index]')!
  const indexBefore = Number(virtualItemBefore.getAttribute('data-index'))
  const offsetBefore = indexBefore * 36 - viewport.scrollTop
  const pinButton = within(rowEl).getByRole('button')
  fireEvent.click(pinButton)

  // Pinned-group header + first pinned row insert 2 rows (72px at jsdom's uniform 36px height).
  await waitFor(() => expect(viewport.scrollTop).toBe(initialTop + 72))
  const pinnedProviderRow = viewport.querySelector<HTMLElement>(
    '[data-model-selector-item-key="provider:openai::model-25"]'
  )!
  expect(pinnedProviderRow).not.toBeNull()
  const indexAfterPin = Number(pinnedProviderRow.closest<HTMLElement>('[data-index]')!.getAttribute('data-index'))
  expect(indexAfterPin * 36 - viewport.scrollTop).toBe(offsetBefore)
  const unpinButton = within(pinnedProviderRow).getByRole('button', { name: /取消收藏|unpin/i })
  expect(unpinButton).toBeInTheDocument()

  // Unpinning from the provider row returns scrollTop back to initialTop with zero drift.
  fireEvent.click(unpinButton)
  await waitFor(() => expect(viewport.scrollTop).toBe(initialTop))
  const restoredRow = viewport.querySelector<HTMLElement>('[data-model-selector-item-key="provider:openai::model-25"]')!
  const indexAfterUnpin = Number(restoredRow.closest<HTMLElement>('[data-index]')!.getAttribute('data-index'))
  expect(indexAfterUnpin * 36 - viewport.scrollTop).toBe(offsetBefore)
})

it('does not jump back to the selected model on an async navigableKeys update after pinning', async () => {
  mockControls.dynamicPins = true
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  const viewport = await waitFor(() => document.querySelector('.dynamic-virtual-list') as HTMLElement)
  await act(() => vi.advanceTimersByTimeAsync(150))

  const initialTop = 25 * 36
  viewport.scrollTo({ top: initialTop })
  await act(() => vi.advanceTimersByTimeAsync(200))
  const rowEl = await waitFor(() => {
    const el = viewport.querySelector<HTMLElement>('[data-model-selector-item-key="provider:openai::model-25"]')
    expect(el).not.toBeNull()
    return el!
  })
  fireEvent.click(within(rowEl).getByRole('button'))
  await waitFor(() => expect(viewport.scrollTop).toBe(initialTop + 72))
  const afterPinTop = viewport.scrollTop

  // Simulate a second async refetch changing navigableKeys while open.
  act(() => {
    mockControls.extraTailCount = 1
    mockControls.notify()
  })
  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(viewport.scrollTop).toBe(afterPinTop)
})

it('focuses the first matching result when searching immediately after pinning a model', async () => {
  mockControls.dynamicPins = true
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  const viewport = await waitFor(() => document.querySelector('.dynamic-virtual-list') as HTMLElement)
  await act(() => vi.advanceTimersByTimeAsync(150))

  const initialTop = 25 * 36
  viewport.scrollTo({ top: initialTop })
  await act(() => vi.advanceTimersByTimeAsync(200))
  const rowEl = await waitFor(() => {
    const el = viewport.querySelector<HTMLElement>('[data-model-selector-item-key="provider:openai::model-25"]')
    expect(el).not.toBeNull()
    return el!
  })
  fireEvent.click(within(rowEl).getByRole('button'))
  await waitFor(() => expect(viewport.scrollTop).toBe(initialTop + 72))

  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Model 30' } })
  await act(() => vi.advanceTimersByTimeAsync(200))

  await waitFor(() => {
    const activeId = document.querySelector('[aria-activedescendant]')?.getAttribute('aria-activedescendant')
    expect(activeId).toBeTruthy()
    expect(document.getElementById(activeId!)).toHaveTextContent('Model 30')
  })
  expect(viewport.scrollTop).toBe(0)
})

it('does not apply a stale pin anchor after pinning during search and clearing search', async () => {
  mockControls.dynamicPins = true
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  const viewport = await waitFor(() => document.querySelector('.dynamic-virtual-list') as HTMLElement)
  await act(() => vi.advanceTimersByTimeAsync(150))

  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: 'Model 40' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  const searchRow = await waitFor(() => {
    const el = viewport.querySelector<HTMLElement>('[data-model-selector-item-key="provider:openai::model-40"]')
    expect(el).not.toBeNull()
    return el!
  })
  fireEvent.click(within(searchRow).getByRole('button'))
  await act(() => vi.advanceTimersByTimeAsync(150))

  fireEvent.change(input, { target: { value: '' } })
  await act(() => vi.advanceTimersByTimeAsync(200))

  await waitFor(() => {
    const activeId = document.querySelector('[aria-activedescendant]')?.getAttribute('aria-activedescendant')
    expect(activeId).toBeTruthy()
    expect(document.getElementById(activeId!)).toHaveTextContent('Model 0')
  })
  expect(viewport.scrollTop).toBeLessThanOrEqual(72)
})

it('scrolls to the selected model after switching presentation between popover and dialog', async () => {
  render(
    <ModelSelector
      open
      allowPresentationSwitch
      multiple={false}
      value={items[25].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  const initialViewport = await waitFor(() => document.querySelector('.dynamic-virtual-list') as HTMLElement)
  await waitFor(() => expect(initialViewport.scrollTop).toBeGreaterThan(700))

  const switchButton = screen.getByRole('button', {
    name: /switch to dialog|切换为弹窗|models\.action\.switch_to_dialog/i
  })
  fireEvent.click(switchButton)
  await act(() => vi.advanceTimersByTimeAsync(200))

  const dialogViewport = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('.dynamic-virtual-list')
    expect(el).not.toBeNull()
    expect(el).not.toBe(initialViewport)
    return el!
  })
  await waitFor(() => expect(dialogViewport.scrollTop).toBeGreaterThan(700))
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Model 25')
})

it('marks only one option aria-selected in single-select mode when the selected model is pinned', async () => {
  mockControls.dynamicPins = true
  mockControls.pinnedIds = [items[0].modelId]
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  await waitFor(() => {
    expect(screen.getByTestId('model-selector-item-pinned-openai::model-0')).toBeInTheDocument()
    expect(screen.getByTestId('model-selector-item-openai::model-0')).toBeInTheDocument()
  })

  const selectedOptions = document.querySelectorAll('[role="option"][aria-selected="true"]')
  expect(selectedOptions).toHaveLength(1)
  expect(selectedOptions[0]).toBe(screen.getByTestId('model-selector-item-pinned-openai::model-0'))
  expect(screen.getByTestId('model-selector-item-openai::model-0')).toHaveAttribute('aria-selected', 'false')

  // During search the pinned section is omitted, so the provider row carries aria-selected="true".
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Model 0' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  await waitFor(() => {
    expect(screen.queryByTestId('model-selector-item-pinned-openai::model-0')).toBeNull()
    const optionsDuringSearch = document.querySelectorAll('[role="option"][aria-selected="true"]')
    expect(optionsDuringSearch).toHaveLength(1)
    expect(optionsDuringSearch[0]).toBe(screen.getByTestId('model-selector-item-openai::model-0'))
  })
})

it('accepts immediate hover after ArrowDown stays within the viewport', async () => {
  const { activeOption, enter, onSelect, viewport } = await openHoveredList()
  fireEvent.keyDown(window, { key: 'ArrowDown' })
  await act(() => vi.advanceTimersByTimeAsync(20))
  expect(viewport.scrollTop).toBe(0)
  expect(activeOption()).toHaveTextContent(/Model 2$/)
  const target = screen.getByText('Model 3')
  const point = { clientX: 80, clientY: 126 }
  fireEvent(target, new MouseEvent('pointermove', { bubbles: true, ...point }))
  fireEvent.mouseEnter(target, point)
  expect(activeOption()).toHaveTextContent(/Model 3$/)
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[3].model)
})

async function revealClippedModel() {
  viewportHeight = 348
  const list = await openHoveredList()
  const { activeOption, enter, hitTest, onSelect, scrollAway, viewport } = list
  scrollAway(10 * 36 + 10 - viewportHeight)
  await act(() => vi.advanceTimersByTimeAsync(150))
  const pointer = { clientX: 80, clientY: viewportHeight - 5 }
  fireEvent.mouseEnter(screen.getByText('Model 10'), pointer)
  expect(activeOption()).toHaveTextContent('Model 10')

  // Chromium updates scrollTop before dispatching scroll on a later frame.
  Object.defineProperty(viewport, 'scrollTo', {
    value: ({ top }: ScrollToOptions) => {
      viewport.scrollTop = top ?? 0
    }
  })
  enter()
  expect(onSelect).not.toHaveBeenCalled()
  expect(viewport.scrollTop + viewportHeight).toBeGreaterThanOrEqual(11 * 36)
  const underneath = screen.getByText('Model 14')
  expect(Math.floor((viewport.scrollTop + pointer.clientY) / 36)).toBe(14)
  hitTest.mockReturnValue(underneath)
  const hover = (target = underneath, point = pointer) => {
    // JSDOM lacks PointerEvent, so use a bubbling mouse event to preserve client coordinates.
    fireEvent(
      target,
      new MouseEvent('pointermove', { bubbles: true, clientX: point.clientX + 0.5, clientY: point.clientY + 0.5 })
    )
    fireEvent.mouseEnter(target, point)
  }
  return { ...list, hover, pointer }
}

it('keeps the clipped model through stationary hover before, during and after reveal scrolling', async () => {
  const { activeOption, enter, hover, onSelect, viewport } = await revealClippedModel()
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')
  fireEvent.scroll(viewport)
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')
  await act(() => vi.advanceTimersByTimeAsync(150))
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[10].model)
})

it.each([true, false])('confirms the revealed model after late scroll events (idle: %s)', async (idle) => {
  const { activeOption, enter, onSelect, viewport } = await revealClippedModel()
  await act(() => vi.advanceTimersByTimeAsync(160))
  fireEvent.scroll(viewport)
  await act(() => vi.advanceTimersByTimeAsync(50))
  viewport.scrollTop += 2
  fireEvent.scroll(viewport)
  if (idle) await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent('Model 10')
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[10].model)
})

it('resumes hover only when the pointer moves after revealing a clipped model', async () => {
  const { activeOption, hover, pointer, viewport } = await revealClippedModel()
  fireEvent.scroll(viewport)
  await act(() => vi.advanceTimersByTimeAsync(150))
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')
  hover(screen.getByText('Model 13'), { ...pointer, clientY: pointer.clientY - 36 })
  expect(activeOption()).toHaveTextContent('Model 13')
})

it('resumes hover on movement within the same row after reveal scrolling settles', async () => {
  const { activeOption, enter, hover, onSelect, pointer, viewport } = await revealClippedModel()
  fireEvent.scroll(viewport)
  await act(() => vi.advanceTimersByTimeAsync(150))
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')

  const target = screen.getByText('Model 14')
  fireEvent(target, new MouseEvent('pointermove', { bubbles: true, ...pointer, clientX: pointer.clientX + 8 }))
  expect.soft(activeOption()).toHaveTextContent('Model 14')
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[14].model)
})

it.each([true, false])('tracks movement within the same row during reveal scrolling (idle: %s)', async (idle) => {
  const { activeOption, enter, hover, onSelect, pointer, viewport } = await revealClippedModel()
  fireEvent.scroll(viewport)
  hover()
  const target = screen.getByText('Model 14')
  fireEvent(target, new MouseEvent('pointermove', { bubbles: true, ...pointer, clientX: pointer.clientX + 8 }))
  if (idle) {
    await act(() => vi.advanceTimersByTimeAsync(150))
    expect.soft(activeOption()).toHaveTextContent('Model 14')
  }
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[14].model)
})

async function revealClippedModelWithPointerOutside() {
  viewportHeight = 348
  const onSelect = vi.fn()
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[10].model}
      mountStrategy="lazy-keep"
      trigger={<button type="button">Choose model</button>}
      onSelect={onSelect}
    />
  )
  await screen.findByText('Model 10')
  await act(() => vi.advanceTimersByTimeAsync(200))
  const viewport = document.querySelector('.dynamic-virtual-list') as HTMLElement
  const activeOption = () =>
    document.getElementById(document.querySelector('[aria-activedescendant]')!.getAttribute('aria-activedescendant')!)
  const enter = () => fireEvent.keyDown(window, { key: 'Enter' })

  // Keep the pointer outside the listbox so lastPointerRef remains null.
  viewport.scrollTo({ top: 10 * 36 + 10 - viewportHeight })
  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent('Model 10')

  // Chromium updates scrollTop before dispatching scroll on a later frame.
  Object.defineProperty(viewport, 'scrollTo', {
    value: ({ top }: ScrollToOptions) => {
      viewport.scrollTop = top ?? 0
    }
  })
  enter()
  expect(onSelect).not.toHaveBeenCalled()
  expect(viewport.scrollTop + viewportHeight).toBeGreaterThanOrEqual(11 * 36)
  const pointer = { clientX: 80, clientY: viewportHeight - 5 }
  expect(Math.floor((viewport.scrollTop + pointer.clientY) / 36)).toBe(14)
  const target = screen.getByText('Model 14')
  const hitTest = vi.fn((x: number, y: number): Element | null =>
    x === pointer.clientX && y === pointer.clientY ? target : null
  )
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hitTest })
  return { activeOption, enter, onSelect, pointer, target, viewport }
}

it('focuses and confirms a row entered from outside during the reveal guard window', async () => {
  const { activeOption, enter, onSelect, pointer, target } = await revealClippedModelWithPointerOutside()
  // Chromium dispatches boundary mouseenter before the matching pointermove.
  fireEvent.mouseEnter(target, pointer)
  fireEvent(target, new MouseEvent('pointermove', { bubbles: true, ...pointer }))
  expect.soft(activeOption()).toHaveTextContent('Model 14')
  await act(() => vi.advanceTimersByTimeAsync(150))
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[14].model)
})

it.each([true, false])(
  'focuses and confirms a row entered from outside during reveal scrolling (idle: %s)',
  async (idle) => {
    const { activeOption, enter, onSelect, pointer, target, viewport } = await revealClippedModelWithPointerOutside()
    fireEvent.scroll(viewport)
    // Chromium dispatches boundary mouseenter before the matching pointermove.
    fireEvent.mouseEnter(target, pointer)
    fireEvent(target, new MouseEvent('pointermove', { bubbles: true, ...pointer }))
    if (idle) {
      await act(() => vi.advanceTimersByTimeAsync(150))
      expect.soft(activeOption()).toHaveTextContent('Model 14')
    }
    enter()
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[14].model)
  }
)

it('keeps focus on the pinned provider row when pin scroll anchoring dispatches a late scroll event', async () => {
  mockControls.dynamicPins = true
  mockControls.includeProviderHeader = true
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  const viewport = await waitFor(() => document.querySelector('.dynamic-virtual-list') as HTMLElement)
  await act(() => vi.advanceTimersByTimeAsync(150))

  const initialTop = 26 * 36
  viewport.scrollTo({ top: initialTop })
  await act(() => vi.advanceTimersByTimeAsync(200))
  const rowEl = await waitFor(() => {
    const el = viewport.querySelector<HTMLElement>('[data-model-selector-item-key="provider:openai::model-25"]')
    expect(el).not.toBeNull()
    return el!
  })
  const pointer = { clientX: 80, clientY: 54 }
  fireEvent.mouseEnter(rowEl, pointer)
  const activeOption = () =>
    document.getElementById(document.querySelector('[aria-activedescendant]')!.getAttribute('aria-activedescendant')!)
  expect(activeOption()).toHaveTextContent('Model 25')

  // Defer the scroll event past the initial 150ms programmatic scroll window.
  Object.defineProperty(viewport, 'scrollTo', {
    configurable: true,
    value: ({ top }: ScrollToOptions) => {
      viewport.scrollTop = top ?? 0
    }
  })
  const hitTest = vi.fn((x: number, y: number): Element | null =>
    x === pointer.clientX && y === pointer.clientY ? screen.queryByText('Model 27') : null
  )
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hitTest })

  fireEvent.click(within(rowEl).getByRole('button'))
  await waitFor(() => expect(viewport.scrollTop).toBe(initialTop + 72))
  await act(() => vi.advanceTimersByTimeAsync(160))
  fireEvent.scroll(viewport)
  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent('Model 25')
})

it.each([false, true])(
  'keeps the selected model when stationary mouseenter hits another row during initial opening scroll (idle: %s)',
  async (idle) => {
    const onSelect = vi.fn()
    const view = (open: boolean) => (
      <ModelSelector
        open={open}
        multiple={false}
        value={items[25].model}
        trigger={<button type="button">Choose model</button>}
        onSelect={onSelect}
      />
    )
    const { rerender } = render(view(false))
    rerender(view(true))

    const activeOption = () =>
      document.getElementById(
        document.querySelector('[aria-activedescendant]')?.getAttribute('aria-activedescendant') ?? ''
      )
    const viewport = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.dynamic-virtual-list')
      expect(el).not.toBeNull()
      expect(el!.scrollTop).toBeGreaterThan(700)
      expect(activeOption()).toHaveTextContent('Model 25')
      return el!
    })
    const otherRow = screen.getByText('Model 28')
    const pointer = { clientX: 80, clientY: 120 }
    const hitTest = vi.fn((x: number, y: number): Element | null =>
      x === pointer.clientX && y === pointer.clientY ? otherRow : null
    )
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hitTest })

    expect(viewport.scrollTop).toBeGreaterThan(700)
    // Stationary pointer brought over another row by panel animation dispatches mouseenter without pointermove.
    fireEvent.mouseEnter(otherRow, pointer)
    if (idle) await act(() => vi.advanceTimersByTimeAsync(150))

    expect.soft(activeOption()).toHaveTextContent('Model 25')
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[25].model)
  }
)

it('keeps the selected model when stationary mouseenter hits another row before a deferred opening scroll arrives', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: function (this: HTMLElement, options: ScrollToOptions) {
      if (this.scrollTop === (options.top ?? 0)) return
      this.scrollTop = options.top ?? 0
    }
  })

  const onSelect = vi.fn()
  const view = (open: boolean) => (
    <ModelSelector
      open={open}
      multiple={false}
      value={items[25].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={onSelect}
    />
  )
  const { rerender } = render(view(false))
  rerender(view(true))

  const activeOption = () =>
    document.getElementById(
      document.querySelector('[aria-activedescendant]')?.getAttribute('aria-activedescendant') ?? ''
    )
  const viewport = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('.dynamic-virtual-list')
    expect(el).not.toBeNull()
    expect(el!.scrollTop).toBeGreaterThan(700)
    expect(activeOption()).toHaveTextContent('Model 25')
    return el!
  })
  const otherRow = screen.getByText('Model 3')
  const pointer = { clientX: 80, clientY: 120 }
  const hitTest = vi.fn((x: number, y: number): Element | null =>
    x === pointer.clientX && y === pointer.clientY ? otherRow : null
  )
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hitTest })

  // Stationary mouseenter arrives before the deferred scroll event marks isScrollingRef=true.
  fireEvent.mouseEnter(otherRow, pointer)
  expect(activeOption()).toHaveTextContent('Model 25')

  fireEvent.scroll(viewport)
  await act(() => vi.advanceTimersByTimeAsync(150))

  expect(activeOption()).toHaveTextContent('Model 25')
  fireEvent.keyDown(window, { key: 'Enter' })
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[25].model)
})

it('focuses and confirms a hovered row after intra-row movement following a delayed opening scroll', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: function (this: HTMLElement, options: ScrollToOptions) {
      if (this.scrollTop === (options.top ?? 0)) return
      this.scrollTop = options.top ?? 0
    }
  })

  const onSelect = vi.fn()
  const view = (open: boolean) => (
    <ModelSelector
      open={open}
      multiple={false}
      value={items[25].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={onSelect}
    />
  )
  const { rerender } = render(view(false))
  rerender(view(true))

  const activeOption = () =>
    document.getElementById(
      document.querySelector('[aria-activedescendant]')?.getAttribute('aria-activedescendant') ?? ''
    )
  const viewport = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('.dynamic-virtual-list')
    expect(el).not.toBeNull()
    expect(el!.scrollTop).toBeGreaterThan(700)
    expect(activeOption()).toHaveTextContent('Model 25')
    return el!
  })

  await act(() => vi.advanceTimersByTimeAsync(160))
  fireEvent.scroll(viewport)

  const otherRow = await waitFor(() => screen.getByText('Model 28'))
  fireEvent.mouseEnter(otherRow, { clientX: 80, clientY: 120 })
  expect(activeOption()).toHaveTextContent('Model 25')

  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent('Model 25')

  // Subpixel jitter should not steal focus before real pointer movement.
  fireEvent(otherRow, new MouseEvent('pointermove', { bubbles: true, clientX: 80.5, clientY: 120 }))
  expect(activeOption()).toHaveTextContent('Model 25')

  fireEvent(otherRow, new MouseEvent('pointermove', { bubbles: true, clientX: 88, clientY: 120 }))
  expect(activeOption()).toHaveTextContent('Model 28')

  fireEvent.keyDown(window, { key: 'Enter' })
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[28].model)
})

it('focuses and confirms a hovered row after intra-row movement following an opening scroll', async () => {
  const onSelect = vi.fn()
  const view = (open: boolean) => (
    <ModelSelector
      open={open}
      multiple={false}
      value={items[25].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={onSelect}
    />
  )
  const { rerender } = render(view(false))
  rerender(view(true))

  const activeOption = () =>
    document.getElementById(
      document.querySelector('[aria-activedescendant]')?.getAttribute('aria-activedescendant') ?? ''
    )
  await waitFor(() => {
    const el = document.querySelector<HTMLElement>('.dynamic-virtual-list')
    expect(el).not.toBeNull()
    expect(el!.scrollTop).toBeGreaterThan(700)
    expect(activeOption()).toHaveTextContent('Model 25')
  })

  const otherRow = screen.getByText('Model 28')
  fireEvent.mouseEnter(otherRow, { clientX: 80, clientY: 120 })
  expect(activeOption()).toHaveTextContent('Model 25')

  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent('Model 25')

  // Subpixel jitter should not steal focus before real pointer movement.
  fireEvent(otherRow, new MouseEvent('pointermove', { bubbles: true, clientX: 80.5, clientY: 120 }))
  expect(activeOption()).toHaveTextContent('Model 25')

  fireEvent(otherRow, new MouseEvent('pointermove', { bubbles: true, clientX: 88, clientY: 120 }))
  expect(activeOption()).toHaveTextContent('Model 28')

  fireEvent.keyDown(window, { key: 'Enter' })
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[28].model)
})

it('returns focus to the previously hovered row only after real intra-row movement following ArrowDown', async () => {
  const onSelect = vi.fn()
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      trigger={<button type="button">Choose model</button>}
      onSelect={onSelect}
    />
  )

  const activeOption = () =>
    document.getElementById(
      document.querySelector('[aria-activedescendant]')?.getAttribute('aria-activedescendant') ?? ''
    )
  const viewport = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('.dynamic-virtual-list')
    expect(el).not.toBeNull()
    return el!
  })
  await act(() => vi.advanceTimersByTimeAsync(150))

  const row1 = screen.getByText('Model 1')
  fireEvent.mouseEnter(row1, { clientX: 80, clientY: 54 })
  expect(activeOption()).toHaveTextContent('Model 1')

  fireEvent.keyDown(window, { key: 'ArrowDown' })
  await waitFor(() => expect(activeOption()).toHaveTextContent('Model 2'))
  await act(() => vi.advanceTimersByTimeAsync(160))
  expect(viewport.scrollTop).toBe(0)

  // Subpixel jitter should keep the keyboard focus until the pointer actually moves.
  fireEvent(row1, new MouseEvent('pointermove', { bubbles: true, clientX: 80.5, clientY: 54 }))
  expect(activeOption()).toHaveTextContent('Model 2')

  fireEvent(row1, new MouseEvent('pointermove', { bubbles: true, clientX: 88, clientY: 54 }))
  expect(activeOption()).toHaveTextContent('Model 1')

  fireEvent.keyDown(window, { key: 'Enter' })
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[1].model)
})
