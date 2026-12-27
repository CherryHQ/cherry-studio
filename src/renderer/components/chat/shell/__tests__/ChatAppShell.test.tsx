import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { HTMLAttributes, ReactNode, Ref } from 'react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { WindowFrameProvider } from '@renderer/components/chat/shell/WindowFrameContext'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { TabIdContext } from '@renderer/hooks/tab'
import { MinimalModeContext } from '@renderer/hooks/useMinimalMode'

import { ChatAppShell } from '../ChatAppShell'
import ConversationShell from '../ConversationShell'
import {
  getRightPaneWidthPolicy,
  RESOURCE_LIST_PANE_COLLAPSE_DRAG_THRESHOLD,
  RESOURCE_LIST_PANE_DEFAULT_WIDTH,
  RESOURCE_LIST_PANE_MAX_WIDTH,
  RESOURCE_LIST_PANE_MIN_WIDTH,
  type RightPaneWidthPolicy
} from '../paneLayout'
import { predictCenterWidth } from '../paneWidthPolicy'

const originalResizeObserver = globalThis.ResizeObserver

interface ResizeObserverMockInstance {
  callback: ResizeObserverCallback
  observe: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  disconnect: ReturnType<typeof vi.fn<(...args: any[]) => any>>
}

const resizeObserverMockInstances: ResizeObserverMockInstance[] = []

const persistCacheMock = vi.hoisted(() => {
  const state = { width: 240, paneWidth: 460, listPaneWidth: 275, windowWidth: 240 }

  return {
    state,
    setWidth: vi.fn((width: number) => {
      state.width = width
    }),
    setPaneWidth: vi.fn((width: number) => {
      state.paneWidth = width
    }),
    setListPaneWidth: vi.fn((width: number) => {
      state.listPaneWidth = width
    }),
    setWindowWidth: vi.fn((width: number) => {
      state.windowWidth = width
    })
  }
})

interface RightPanelStateMockValue {
  layoutAnimationPending: boolean
  presentationMaximized: boolean
  presentationOpen?: boolean
  fullWidthActive?: boolean
  paneResizing?: boolean
  userOpenSeq?: number
  activePaneWidth?: RightPaneWidthPolicy
  dockPosition?: 'right' | 'bottom'
}

const composerElevatedMock = vi.hoisted(() => ({ current: false }))
const platformMock = vi.hoisted(() => ({ isWin: false }))
const rightPanelStateMock = vi.hoisted(() => ({
  current: undefined as RightPanelStateMockValue | undefined
}))

vi.mock(import('@renderer/utils/platform'), async (importOriginal) => ({
  ...(await importOriginal()),
  get isWin() {
    return platformMock.isWin
  }
}))

vi.mock('@renderer/utils/style', () => ({
  cn: (...inputs: unknown[]) => inputs.filter(Boolean).join(' ')
}))

vi.mock('@data/hooks/useCache', () => ({
  useCache: vi.fn(() => [persistCacheMock.state.windowWidth, persistCacheMock.setWindowWidth]),
  usePersistCache: vi.fn((key: string) => {
    if (key === 'ui.chat.browser_pane.width') return [null, vi.fn()]
    if (key === 'ui.chat.artifact_pane.width') return [persistCacheMock.state.paneWidth, persistCacheMock.setPaneWidth]
    if (key === 'ui.chat.resource_pane.width')
      return [persistCacheMock.state.listPaneWidth, persistCacheMock.setListPaneWidth]
    return [persistCacheMock.state.width, persistCacheMock.setWidth]
  })
}))

vi.mock('../../panes/Shell', () => ({
  useOptionalRightPanelState: () => rightPanelStateMock.current,
  useRightPanelComposerElevated: () => composerElevatedMock.current
}))

vi.mock('../paneWidthPolicy', { spy: true })

type MotionDivProps = HTMLAttributes<HTMLDivElement> & {
  animate?: unknown
  exit?: unknown
  initial?: unknown
  layout?: unknown
  layoutDependency?: unknown
  ref?: Ref<HTMLDivElement>
  transition?: unknown
}

vi.mock('motion/react', () => {
  return {
    AnimatePresence: ({ children }: { children: ReactNode }) => children,
    motion: {
      div: ({ ref, children, ...props }: MotionDivProps) => {
        const domProps = { ...props }
        delete domProps.animate
        delete domProps.exit
        delete domProps.initial
        delete domProps.layout
        delete domProps.layoutDependency
        delete domProps.transition

        return (
          <div ref={ref} {...domProps}>
            {children}
          </div>
        )
      }
    }
  }
})

describe('ChatAppShell', () => {
  beforeEach(() => {
    rightPanelStateMock.current = undefined
    composerElevatedMock.current = false
    platformMock.isWin = false
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1200,
      writable: true
    })
    resizeObserverMockInstances.length = 0
    globalThis.ResizeObserver = vi.fn(function ResizeObserverMock(callback: ResizeObserverCallback) {
      const instance = {
        callback,
        observe: vi.fn(),
        disconnect: vi.fn()
      }
      resizeObserverMockInstances.push(instance)

      return {
        observe: instance.observe,
        disconnect: instance.disconnect
      } as unknown as ResizeObserver
    })
  })

  afterEach(() => {
    persistCacheMock.state.width = RESOURCE_LIST_PANE_DEFAULT_WIDTH
    persistCacheMock.state.paneWidth = 460
    persistCacheMock.state.listPaneWidth = 275
    persistCacheMock.state.windowWidth = RESOURCE_LIST_PANE_DEFAULT_WIDTH
    persistCacheMock.setWidth.mockClear()
    persistCacheMock.setPaneWidth.mockClear()
    persistCacheMock.setListPaneWidth.mockClear()
    persistCacheMock.setWindowWidth.mockClear()
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    document.documentElement.style.removeProperty('--assistants-width')
    vi.restoreAllMocks()
    globalThis.ResizeObserver = originalResizeObserver
  })

  it('keeps the sidebar toggle in the minimal conversation header when the right pane opens', () => {
    const view = () => (
      <MinimalModeContext value={{ enabled: true, homeTabId: 'home' }}>
        <TabIdContext value="home">
          <ConversationShell
            renderMainHeader={(bar) => <header>{bar}</header>}
            center={<section />}
            topRightTool={<button type="button">Toggle sidebar</button>}
            showTopRightToolWhenPaneOpen
            rightPane={<aside />}
          />
        </TabIdContext>
      </MinimalModeContext>
    )
    const { rerender } = render(view())
    const toggle = screen.getByRole('button', { name: 'Toggle sidebar' })
    rightPanelStateMock.current = {
      presentationOpen: true,
      presentationMaximized: false,
      layoutAnimationPending: false
    }
    rerender(view())

    expect(screen.getByRole('banner')).toContainElement(toggle)
    expect(toggle).toBeVisible()
  })

  it('keeps the Windows minimal-mode toolbar above both the conversation and the right pane', () => {
    platformMock.isWin = true

    render(
      <MinimalModeContext value={{ enabled: true, homeTabId: 'home' }}>
        <TabIdContext value="home">
          <ChatAppShell mainHeader={<header>Toolbar</header>} main={<section />} rightPane={<aside />} />
        </TabIdContext>
      </MinimalModeContext>
    )

    const toolbar = screen.getByRole('banner')
    expect(toolbar.parentElement?.nextElementSibling).toContainElement(screen.getByRole('complementary'))
  })

  it('keeps conversation content usable when the main header throws', async () => {
    const user = userEvent.setup()
    function BrokenHeader(): ReactNode {
      throw new Error('header failed')
    }
    function Conversation() {
      const [count, setCount] = useState(0)
      return (
        <button type="button" onClick={() => setCount(count + 1)}>
          Messages: {count}
        </button>
      )
    }
    render(
      <ErrorBoundary fallbackComponent={() => <div>Whole page failed</div>}>
        <ChatAppShell mainHeader={<BrokenHeader />} main={<Conversation />} />
      </ErrorBoundary>
    )
    expect(screen.queryByText('Whole page failed')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Messages: 0' }))
    expect(screen.getByRole('button', { name: 'Messages: 1' })).toBeVisible()
  })

  it('scopes the message-well theme surface to the conversation center', () => {
    const { container } = render(
      <ChatAppShell centerId="chat-main" pane={<div data-testid="pane" />} paneOpen main={<div data-testid="main" />} />
    )

    // The public message-well token belongs to the conversation, while its rails keep the frame surface.
    expect(container.querySelector('#chat-main')).toHaveClass('bg-chat-message-well')
    expect(container.querySelector('[data-chat-app-shell-root]')).not.toHaveClass('bg-chat-message-well')
    expect(screen.getByTestId('pane').closest('[data-resource-list-pane]')).not.toHaveClass('bg-chat-message-well')
  })

  it('keeps the pane mounted when keyed center content changes', () => {
    const paneMounts: string[] = []

    function Pane() {
      const [count, setCount] = useState(0)

      useEffect(() => {
        paneMounts.push('mounted')
      }, [])

      return (
        <button type="button" onClick={() => setCount((value) => value + 1)}>
          pane count {count}
        </button>
      )
    }

    const { rerender } = render(
      <ChatAppShell
        pane={<Pane />}
        paneOpen
        centerContent={<div key="topic-1">topic 1 content</div>}
        topBar={<div>topic 1 nav</div>}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'pane count 0' }))

    expect(screen.getByRole('button', { name: 'pane count 1' })).toBeInTheDocument()

    rerender(
      <ChatAppShell
        pane={<Pane />}
        paneOpen
        centerContent={<div key="topic-2">topic 2 content</div>}
        topBar={<div>topic 2 nav</div>}
      />
    )

    expect(screen.getByRole('button', { name: 'pane count 1' })).toBeInTheDocument()
    expect(screen.queryByText('topic 1 content')).not.toBeInTheDocument()
    expect(screen.getByText('topic 2 content')).toBeInTheDocument()
  })

  it('keeps pane state while it is collapsed and reopened', async () => {
    const user = userEvent.setup()

    function Pane() {
      const [query, setQuery] = useState('')

      return <input aria-label="Pane query" value={query} onChange={(event) => setQuery(event.target.value)} />
    }

    const { container, rerender } = render(<ChatAppShell pane={<Pane />} paneOpen centerContent={<div />} />)

    await user.type(screen.getByRole('textbox', { name: 'Pane query' }), 'persisted')

    rerender(<ChatAppShell pane={<Pane />} paneOpen={false} centerContent={<div />} />)

    const navigationPane = container.querySelector('[data-ui~="part:conversation-navigation"]')
    expect(navigationPane).toHaveAttribute('aria-hidden', 'true')
    expect(navigationPane).toHaveAttribute('inert')
    expect(screen.getByLabelText('Pane query')).toHaveValue('persisted')

    rerender(<ChatAppShell pane={<Pane />} paneOpen centerContent={<div />} />)

    expect(screen.getByRole('textbox', { name: 'Pane query' })).toHaveValue('persisted')
  })

  it('hides the open sidebar immediately for an auxiliary page and restores its controls', () => {
    const pane = <button type="button">Sidebar action</button>
    const centerContent = <div>Page content</div>
    const { rerender } = render(<ChatAppShell pane={pane} paneOpen centerContent={centerContent} />)

    rerender(<ChatAppShell pane={pane} paneOpen hideLeftPane centerContent={centerContent} />)
    expect(screen.getByText('Sidebar action')).not.toBeVisible()
    expect(screen.getByText('Page content')).toBeVisible()

    rerender(<ChatAppShell pane={pane} paneOpen centerContent={centerContent} />)
    expect(screen.getByRole('button', { name: 'Sidebar action' })).toBeVisible()
  })

  it('defers mounting a pane that has never been opened', () => {
    const { rerender } = render(<ChatAppShell pane={<aside>topics</aside>} paneOpen={false} centerContent={<div />} />)

    expect(screen.queryByText('topics')).not.toBeInTheDocument()

    rerender(<ChatAppShell pane={<aside>topics</aside>} paneOpen centerContent={<div />} />)

    expect(screen.getByText('topics')).toBeInTheDocument()
  })

  it('mounts the pane only in the selected position', () => {
    const { rerender } = render(
      <ChatAppShell pane={<aside>topics</aside>} paneOpen panePosition="left" centerContent={<div />} />
    )

    rerender(<ChatAppShell pane={<aside>topics</aside>} paneOpen panePosition="right" centerContent={<div />} />)

    expect(screen.getAllByText('topics')).toHaveLength(1)
  })

  it('drives the left resource pane width from persist cache', () => {
    persistCacheMock.state.width = 180

    render(<ChatAppShell pane={<aside>topics</aside>} paneOpen main={<div />} />)

    expect(document.documentElement.style.getPropertyValue('--assistants-width')).toBe(
      `${RESOURCE_LIST_PANE_MIN_WIDTH}px`
    )
  })

  it('clamps the left splitter Home key to the configured minimum', () => {
    const { container } = render(<ChatAppShell pane={<aside>topics</aside>} paneOpen main={<div />} />)
    const handle = container.querySelector('[data-resource-list-pane-resize-handle]')

    if (!handle) throw new Error('Expected resource list pane resize handle')

    fireEvent.keyDown(handle, { key: 'Home' })

    expect(persistCacheMock.setWidth).toHaveBeenCalledWith(RESOURCE_LIST_PANE_MIN_WIDTH)
  })

  it('keeps detached left-pane resizing local to its renderer window', () => {
    const { container } = render(
      <WindowFrameProvider value={{ mode: 'window' }}>
        <ChatAppShell pane={<aside>topics</aside>} paneOpen main={<div />} />
      </WindowFrameProvider>
    )
    const handle = container.querySelector('[data-resource-list-pane-resize-handle]')

    if (!handle) throw new Error('Expected resource list pane resize handle')

    fireEvent.keyDown(handle, { key: 'Home' })

    expect(persistCacheMock.setWindowWidth).toHaveBeenCalledWith(RESOURCE_LIST_PANE_MIN_WIDTH)
    expect(persistCacheMock.setWidth).not.toHaveBeenCalled()
  })

  it('saves drag width at or above the minimum and cleans document resize styles', () => {
    const onPaneCollapse = vi.fn()
    const { container } = render(
      <ChatAppShell pane={<aside>topics</aside>} paneOpen onPaneCollapse={onPaneCollapse} main={<div />} />
    )
    const pane = container.querySelector('[data-resource-list-pane]')
    const handle = container.querySelector('[data-resource-list-pane-resize-handle]')

    if (!pane || !handle) {
      throw new Error('Expected resource list pane and resize handle')
    }

    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 275, 500))

    fireEvent.mouseDown(handle, { clientX: 375 })
    expect(document.body.style.cursor).toBe('col-resize')
    expect(document.body.style.userSelect).toBe('none')
    expect(pane).toHaveAttribute('data-resizing', 'true')

    fireEvent.mouseMove(document, { clientX: 350 })
    fireEvent.mouseMove(document, { clientX: 600 })

    expect(persistCacheMock.setWidth).toHaveBeenNthCalledWith(1, 250)
    expect(persistCacheMock.setWidth).toHaveBeenNthCalledWith(2, RESOURCE_LIST_PANE_MAX_WIDTH)
    expect(onPaneCollapse).not.toHaveBeenCalled()

    fireEvent.mouseUp(document)

    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    expect(pane).not.toHaveAttribute('data-resizing')
  })

  it('cleans the left resource pane resize state on window blur', () => {
    const { container } = render(<ChatAppShell pane={<aside>topics</aside>} paneOpen main={<div />} />)
    const pane = container.querySelector('[data-resource-list-pane]')
    const handle = container.querySelector('[data-resource-list-pane-resize-handle]')

    if (!pane || !handle) {
      throw new Error('Expected resource list pane and resize handle')
    }

    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 275, 500))

    fireEvent.mouseDown(handle, { clientX: 375 })
    fireEvent.mouseMove(document, { clientX: 350 })
    expect(pane).toHaveAttribute('data-resizing', 'true')
    expect(document.body.style.cursor).toBe('col-resize')
    expect(persistCacheMock.setWidth).toHaveBeenCalledTimes(1)

    fireEvent.blur(window)

    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    expect(pane).not.toHaveAttribute('data-resizing')

    fireEvent.mouseMove(document, { clientX: 600 })

    expect(persistCacheMock.setWidth).toHaveBeenCalledTimes(1)
  })

  it('clamps below-minimum drag width without collapsing when left drag is below the collapse threshold', () => {
    const onPaneCollapse = vi.fn()
    const { container } = render(
      <ChatAppShell pane={<aside>topics</aside>} paneOpen onPaneCollapse={onPaneCollapse} main={<div />} />
    )
    const pane = container.querySelector('[data-resource-list-pane]')
    const handle = container.querySelector('[data-resource-list-pane-resize-handle]')

    if (!pane || !handle) {
      throw new Error('Expected resource list pane and resize handle')
    }

    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, RESOURCE_LIST_PANE_MIN_WIDTH, 500))

    fireEvent.mouseDown(handle, { clientX: 340 })
    fireEvent.mouseMove(document, { clientX: 100 + RESOURCE_LIST_PANE_MIN_WIDTH - 1 })

    expect(persistCacheMock.setWidth).toHaveBeenCalledWith(RESOURCE_LIST_PANE_MIN_WIDTH)
    expect(onPaneCollapse).not.toHaveBeenCalled()
    expect(document.body.style.cursor).toBe('col-resize')
    expect(document.body.style.userSelect).toBe('none')
    expect(pane).toHaveAttribute('data-resizing', 'true')
  })

  it('collapses the left resource pane after resizing cleanup when dragging below the minimum width past the collapse threshold', async () => {
    let pane: Element | null = null
    const onPaneCollapse = vi.fn(() => {
      expect(pane).not.toHaveAttribute('data-resizing')
    })
    const { container } = render(
      <ChatAppShell pane={<aside>topics</aside>} paneOpen onPaneCollapse={onPaneCollapse} main={<div />} />
    )
    pane = container.querySelector('[data-resource-list-pane]')
    const handle = container.querySelector('[data-resource-list-pane-resize-handle]')

    if (!pane || !handle) {
      throw new Error('Expected resource list pane and resize handle')
    }

    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, RESOURCE_LIST_PANE_MIN_WIDTH, 500))

    fireEvent.mouseDown(handle, { clientX: 340 })
    fireEvent.mouseMove(document, { clientX: 340 - RESOURCE_LIST_PANE_COLLAPSE_DRAG_THRESHOLD - 1 })

    expect(persistCacheMock.setWidth).toHaveBeenCalledWith(RESOURCE_LIST_PANE_DEFAULT_WIDTH)
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    expect(pane).not.toHaveAttribute('data-resizing')

    await waitFor(() => expect(onPaneCollapse).toHaveBeenCalledTimes(1))

    fireEvent.mouseMove(document, { clientX: 600 })

    expect(persistCacheMock.setWidth).toHaveBeenCalledTimes(1)
  })

  it('does not collapse on rightward drag even if the measured width is below the minimum', () => {
    const onPaneCollapse = vi.fn()
    const { container } = render(
      <ChatAppShell pane={<aside>topics</aside>} paneOpen onPaneCollapse={onPaneCollapse} main={<div />} />
    )
    const pane = container.querySelector('[data-resource-list-pane]')
    const handle = container.querySelector('[data-resource-list-pane-resize-handle]')

    if (!pane || !handle) {
      throw new Error('Expected resource list pane and resize handle')
    }

    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 0, RESOURCE_LIST_PANE_MIN_WIDTH, 500))

    fireEvent.mouseDown(handle, { clientX: 250 })
    fireEvent.mouseMove(document, { clientX: 260 })

    expect(persistCacheMock.setWidth).toHaveBeenCalledWith(RESOURCE_LIST_PANE_MIN_WIDTH)
    expect(onPaneCollapse).not.toHaveBeenCalled()
    expect(document.body.style.cursor).toBe('col-resize')
    expect(document.body.style.userSelect).toBe('none')
    expect(pane).toHaveAttribute('data-resizing', 'true')
  })

  // ── Predicted-center auto-collapse (single source, level + hysteresis) ──
  // Mock defaults: list width 240 → with the panel closed, predictedCenter =
  // shell − 240; collapse below shell=600, restore (4px hysteresis) at shell≥604.

  it('auto-collapses from the first non-zero shell measurement when the predicted center is squeezed', () => {
    const onPaneAutoCollapseChange = vi.fn()

    render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    notifyObservedShellWidth(599)

    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(1)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledWith(true)
  })

  it('predicts collapse using the browser third of the measured shell', () => {
    const onPaneAutoCollapseChange = vi.fn()
    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: false,
      presentationOpen: true,
      activePaneWidth: getRightPaneWidthPolicy('browser')
    }
    render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )
    // 900 / 3 = 300, leaving 360 with the 240 px list; the minimum 255 would leave 405.
    notifyObservedShellWidth(900)
    expect(predictCenterWidth).toHaveBeenLastCalledWith(expect.objectContaining({ shellWidth: 900, paneWidth: 300 }))
    expect(onPaneAutoCollapseChange).not.toHaveBeenCalledWith(true)
  })

  it('predicts detached auto-collapse from the same renderer-local list width used by its splitter', () => {
    persistCacheMock.state.width = RESOURCE_LIST_PANE_MIN_WIDTH
    persistCacheMock.state.windowWidth = RESOURCE_LIST_PANE_MAX_WIDTH
    const onPaneAutoCollapseChange = vi.fn()

    render(
      <WindowFrameProvider value={{ mode: 'window' }}>
        <ChatAppShell
          pane={<aside>topics</aside>}
          paneOpen
          onPaneAutoCollapseChange={onPaneAutoCollapseChange}
          main={<div />}
        />
      </WindowFrameProvider>
    )

    notifyObservedShellWidth(700)

    expect(onPaneAutoCollapseChange).toHaveBeenCalledWith(true)
  })

  it('predicts the center from the presented panel, so a stale artifact width cannot strand the list', () => {
    const onPaneAutoCollapseChange = vi.fn()
    // The artifact pane was dragged wide once; the list actually on screen is only 275.
    persistCacheMock.state.paneWidth = 720
    persistCacheMock.state.listPaneWidth = 275
    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: false,
      presentationOpen: true,
      activePaneWidth: getRightPaneWidthPolicy('navigation-list')
    }

    render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    notifyObservedShellWidth(500)
    expect(onPaneAutoCollapseChange).toHaveBeenLastCalledWith(true)

    // available = 940 - 240 = 700. With the list's own 275 the center is 425 and the list
    // must come back; reading the artifact's width instead yields exactly 360 — inside the
    // hysteresis band — and the list would stay collapsed forever.
    notifyObservedShellWidth(940)

    expect(onPaneAutoCollapseChange).toHaveBeenLastCalledWith(false)
  })

  it('re-evaluates when the preset changes even though the stored width did not', () => {
    const onPaneAutoCollapseChange = vi.fn()
    // Both presets happen to hold 275, so only the floor (200 vs 255) separates the verdicts.
    persistCacheMock.state.paneWidth = 275
    persistCacheMock.state.listPaneWidth = 275
    const baseState = { layoutAnimationPending: false, presentationMaximized: false, presentationOpen: true }
    rightPanelStateMock.current = { ...baseState, activePaneWidth: getRightPaneWidthPolicy('navigation-list') }

    const { rerender } = render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    // available = 840 - 240 = 600. The list floor of 200 leaves a 360 center: expanded.
    notifyObservedShellWidth(840)
    expect(onPaneAutoCollapseChange).not.toHaveBeenLastCalledWith(true)

    // Switching to the inspector preset raises the floor to 255, squeezing the center to 345.
    // Keying the evaluation off the stored width alone would miss this: the number is unchanged.
    rightPanelStateMock.current = { ...baseState, activePaneWidth: getRightPaneWidthPolicy('inspector') }
    rerender(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    expect(onPaneAutoCollapseChange).toHaveBeenLastCalledWith(true)
  })

  it('ignores zero-width shell measurements', () => {
    const onPaneAutoCollapseChange = vi.fn()

    render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    notifyObservedShellWidth(0)

    expect(onPaneAutoCollapseChange).not.toHaveBeenCalled()
  })

  it('restores with hysteresis instead of flapping at the threshold', () => {
    const onPaneAutoCollapseChange = vi.fn()

    render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    notifyObservedShellWidth(700)
    expect(onPaneAutoCollapseChange).not.toHaveBeenCalled()

    notifyObservedShellWidth(599)
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(1, true)

    // Dead zone: predicted 361 is neither < 360 nor ≥ 364.
    notifyObservedShellWidth(601)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(1)

    notifyObservedShellWidth(604)
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(2, false)
  })

  it('factors an open docked panel into the prediction', () => {
    const onPaneAutoCollapseChange = vi.fn()
    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: false,
      presentationOpen: true,
      userOpenSeq: 0
    }

    render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    // Panel closed at shell=850 the center would be 610; with the docked panel
    // open (stored 460) the pane takes 255 and the predicted center is 355.
    notifyObservedShellWidth(850)

    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(1)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledWith(true)
  })

  it('does not newly collapse a list the user is not showing', () => {
    const onPaneAutoCollapseChange = vi.fn()

    render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen={false}
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    notifyObservedShellWidth(599)

    expect(onPaneAutoCollapseChange).not.toHaveBeenCalled()
  })

  it('clears the reported auto-collapse when the shell unmounts', () => {
    const onPaneAutoCollapseChange = vi.fn()

    const { unmount } = render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        main={<div />}
      />
    )

    notifyObservedShellWidth(599)
    unmount()

    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(1, true)
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(2, false)
  })

  it('suppresses collapse after a manual expand until the shell net-narrows past the release threshold', () => {
    const onPaneAutoCollapseChange = vi.fn()
    const shellProps = { pane: <aside>topics</aside>, main: <div /> }

    const { rerender } = render(
      <ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />
    )

    notifyObservedShellWidth(599)
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(1, true)

    // User re-expands manually: the source clears and stays hard-blocked.
    rerender(
      <ChatAppShell
        {...shellProps}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        paneManualToggle={{ seq: 1, open: true }}
      />
    )
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(2, false)

    // Narrowing by ≤8px keeps the suppression.
    notifyObservedShellWidth(595)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(2)

    // Net-narrowing past 8px releases and re-evaluates.
    notifyObservedShellWidth(590)
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(3, true)
  })

  it('keeps the manual-expand suppression across docked open flips but releases on a user panel open', () => {
    const onPaneAutoCollapseChange = vi.fn()
    const shellProps = { pane: <aside>topics</aside>, main: <div /> }
    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: false,
      presentationOpen: false,
      userOpenSeq: 0
    }

    const { rerender } = render(
      <ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />
    )

    notifyObservedShellWidth(599)
    rerender(
      <ChatAppShell
        {...shellProps}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        paneManualToggle={{ seq: 1, open: true }}
      />
    )
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(2, false)

    // Non-user docked open (e.g. persisted restore / present flip): still blocked.
    rightPanelStateMock.current = { ...rightPanelStateMock.current, presentationOpen: true }
    rerender(
      <ChatAppShell
        {...shellProps}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        paneManualToggle={{ seq: 1, open: true }}
      />
    )
    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(2)

    // A user-initiated open releases the suppression and evaluates.
    rightPanelStateMock.current = { ...rightPanelStateMock.current, userOpenSeq: 1 }
    rerender(
      <ChatAppShell
        {...shellProps}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        paneManualToggle={{ seq: 1, open: true }}
      />
    )
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(3, true)
  })

  it('re-declares the collapse output when the list opens without a manual signal', () => {
    const onPaneAutoCollapseChange = vi.fn()
    const shellProps = { pane: <aside>topics</aside>, main: <div /> }

    const { rerender } = render(
      <ChatAppShell {...shellProps} paneOpen={false} onPaneAutoCollapseChange={onPaneAutoCollapseChange} />
    )

    notifyObservedShellWidth(599)
    expect(onPaneAutoCollapseChange).not.toHaveBeenCalled()

    // Programmatic expand (history locate, layout reset): evaluate + declare.
    rerender(<ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />)
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(1, true)

    // Re-opening again re-declares even though the internal source is unchanged,
    // so a page-side flag reset can never desync from this source.
    rerender(<ChatAppShell {...shellProps} paneOpen={false} onPaneAutoCollapseChange={onPaneAutoCollapseChange} />)
    rerender(<ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(2)
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(2, true)
  })

  it('re-collapses after a manual collapse cleared the suppression and the list reopens programmatically', () => {
    const onPaneAutoCollapseChange = vi.fn()
    const shellProps = { pane: <aside>topics</aside>, main: <div /> }

    const { rerender } = render(
      <ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />
    )

    notifyObservedShellWidth(599)
    rerender(
      <ChatAppShell
        {...shellProps}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        paneManualToggle={{ seq: 1, open: true }}
      />
    )
    // User then collapses the list manually: suppression ends with the intent.
    rerender(
      <ChatAppShell
        {...shellProps}
        paneOpen={false}
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        paneManualToggle={{ seq: 2, open: false }}
      />
    )
    onPaneAutoCollapseChange.mockClear()

    // Programmatic reopen must collapse again (trigger 4 not hard-blocked).
    rerender(
      <ChatAppShell
        {...shellProps}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        paneManualToggle={{ seq: 2, open: false }}
      />
    )
    expect(onPaneAutoCollapseChange).toHaveBeenCalledWith(true)
  })

  it('freezes on the synchronous maximize flip before the host reports the full-width phase', () => {
    const onPaneAutoCollapseChange = vi.fn()
    const shellProps = { pane: <aside>topics</aside>, main: <div /> }
    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: false,
      presentationOpen: true,
      fullWidthActive: false,
      userOpenSeq: 0
    }

    const { rerender } = render(
      <ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />
    )

    notifyObservedShellWidth(850)
    expect(onPaneAutoCollapseChange).toHaveBeenNthCalledWith(1, true)

    // Maximize click: presentationMaximized flips in the same commit while the
    // host's fullWidthActive report is still one commit behind — the list must
    // not bounce open here even though the docked prediction would restore it.
    rightPanelStateMock.current = { ...rightPanelStateMock.current, presentationMaximized: true }
    rerender(<ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(1)

    // Minimize completes: docked again, unfreeze evaluates once and keeps it collapsed.
    rightPanelStateMock.current = { ...rightPanelStateMock.current, presentationMaximized: false }
    rerender(<ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(1)
  })

  it('defers evaluation during full-width phases and evaluates once on unfreeze', () => {
    const onPaneAutoCollapseChange = vi.fn()
    const shellProps = { pane: <aside>topics</aside>, main: <div /> }
    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: true,
      presentationOpen: true,
      fullWidthActive: true,
      userOpenSeq: 0
    }

    const { rerender } = render(
      <ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />
    )

    notifyObservedShellWidth(599)
    expect(onPaneAutoCollapseChange).not.toHaveBeenCalled()

    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: false,
      presentationOpen: true,
      fullWidthActive: false,
      userOpenSeq: 0
    }
    rerender(<ChatAppShell {...shellProps} paneOpen onPaneAutoCollapseChange={onPaneAutoCollapseChange} />)

    expect(onPaneAutoCollapseChange).toHaveBeenCalledTimes(1)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledWith(true)
  })

  it('renders bottomPane inside the conversation column while keeping main-region flex-row and omitting bottom height from sidebar auto-collapse', () => {
    const onPaneAutoCollapseChange = vi.fn()
    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: false,
      presentationOpen: true,
      fullWidthActive: false,
      userOpenSeq: 0
    }

    const { rerender } = render(
      <ChatAppShell
        pane={<aside>topics</aside>}
        main={<div />}
        bottomPane={<div data-testid="bottom-workbench-slot">bottom</div>}
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
      />
    )

    notifyObservedShellWidth(760)
    expect(onPaneAutoCollapseChange).toHaveBeenCalledWith(true)

    rightPanelStateMock.current = {
      layoutAnimationPending: false,
      presentationMaximized: false,
      presentationOpen: false,
      fullWidthActive: false,
      userOpenSeq: 0
    }
    rerender(
      <ChatAppShell
        pane={<aside>topics</aside>}
        main={<div />}
        bottomPane={<div data-testid="bottom-workbench-slot">bottom</div>}
        bottomPaneMaximized
        paneOpen
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
      />
    )

    const region = document.querySelector('[data-chat-app-shell-main-region]') as HTMLElement
    expect(region.className).toContain('flex-row')
    expect(screen.getByTestId('bottom-workbench-slot')).toBeInTheDocument()
    const center = document.querySelector('[data-chat-app-shell-center]') as HTMLElement
    expect(center.className).toContain('!transform-none')
    expect(onPaneAutoCollapseChange).toHaveBeenLastCalledWith(false)
  })
})

function notifyObservedShellWidth(width: number) {
  const { instance, target } = findResizeObserverTarget('[data-chat-app-shell-root]')
  act(() => {
    instance.callback(
      [
        {
          target,
          contentRect: new DOMRect(0, 0, width, 0)
        } as ResizeObserverEntry
      ],
      {} as ResizeObserver
    )
  })
}

function findResizeObserverTarget(selector: string) {
  const target = document.querySelector(selector)
  if (!target) {
    throw new Error(`Expected ${selector} to exist`)
  }

  const instance = resizeObserverMockInstances.find((candidate) =>
    candidate.observe.mock.calls.some(([observedTarget]) => observedTarget === target)
  )
  if (!instance) {
    throw new Error(`Expected ${selector} to be observed`)
  }

  return { instance, target }
}
