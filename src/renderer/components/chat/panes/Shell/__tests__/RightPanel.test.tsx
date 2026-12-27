import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ButtonHTMLAttributes, ErrorInfo, PropsWithChildren, ReactNode } from 'react'
import { Activity, memo, useLayoutEffect, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { Tooltip } from '@cherrystudio/ui'

import {
  RightPanel,
  type RightPanelCapability,
  type RightPanelComponentProps,
  RightPanelHeaderControls,
  RightPanelProvider,
  type RightPanelReadiness,
  RightPanelShortcut,
  RightPanelViewport,
  useRightPanelActions,
  useRightPanelComposerElevated,
  useRightPanelPresentationMaximized,
  useRightPanelState
} from '../RightPanel'

const commandMock = vi.hoisted(() => ({ handler: undefined as (() => void) | undefined }))

vi.mock('@cherrystudio/ui', async () => {
  const { createContext, use } = await import('react')

  const TooltipSurfaceContext = createContext(true)

  return {
    Tooltip: ({ children, content, isDisabled }: PropsWithChildren<{ content?: unknown; isDisabled?: boolean }>) => {
      const surfaceActive = use(TooltipSurfaceContext)
      return (
        <div
          data-testid="tooltip-trigger"
          data-content={typeof content === 'string' ? content : undefined}
          data-disabled={isDisabled || !surfaceActive ? 'true' : undefined}>
          {children}
        </div>
      )
    },
    TooltipSurface: ({ active = true, children }: PropsWithChildren<{ active?: boolean }>) => (
      <TooltipSurfaceContext value={active}>{children}</TooltipSurfaceContext>
    )
  }
})

vi.mock('@renderer/components/ErrorBoundary', async () => {
  const { Component } = await import('react')

  class MockErrorBoundary extends Component<
    PropsWithChildren<{ onError?: (error: Error, info: ErrorInfo) => void }>,
    { error: Error | null }
  > {
    state = { error: null }

    static getDerivedStateFromError(error: Error) {
      return { error }
    }

    componentDidCatch(error: Error, info: ErrorInfo) {
      this.props.onError?.(error, info)
    }

    render() {
      return this.state.error ? <div role="alert">render error</div> : this.props.children
    }
  }

  return { ErrorBoundary: MockErrorBoundary }
})

vi.mock('@renderer/components/NavbarIcon', () => ({
  default: ({
    children,
    active,
    tone,
    ...props
  }: PropsWithChildren<ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean; tone?: string }>) => (
    <button type="button" data-active={active || undefined} data-tone={tone} {...props}>
      {children}
    </button>
  )
}))

vi.mock('@renderer/components/icons/SidebarToggleIcons', () => ({
  RightSidebarCollapseIcon: () => <span />
}))

vi.mock('@renderer/hooks/command', () => ({
  useCommandHandler: (_command: string, handler: () => void, options: { enabled: boolean }) => {
    commandMock.handler = options.enabled ? handler : undefined
  }
}))

vi.mock('@renderer/hooks/tab', () => ({
  useIsActiveTab: () => true
}))

vi.mock('@renderer/utils/style', () => ({
  cn: (...inputs: unknown[]) => inputs.filter(Boolean).join(' ')
}))

vi.mock('../../../shell/RightPaneHost', () => ({
  // Mirrors the host's phase reporting: it enters the full-width phase with the click and only
  // leaves it once the box has settled, which is what "settle pane" stands in for.
  PersistentRightPaneHost: ({
    cacheKey,
    children,
    maximized,
    maxWidth,
    minWidth,
    open,
    onFullWidthPhaseChange,
    onLayoutAnimationComplete,
    onResizingChange,
    widthPreset
  }: PropsWithChildren<{
    cacheKey?: string
    widthPreset?: string
    maximized?: boolean
    maxWidth?: number
    minWidth?: number
    open: boolean
    onFullWidthPhaseChange?: (active: boolean) => void
    onLayoutAnimationComplete?: (mode: 'closed' | 'docked' | 'maximized') => void
    onResizingChange?: (active: boolean) => void
  }>) => {
    useLayoutEffect(() => {
      if (maximized) onFullWidthPhaseChange?.(true)
    }, [maximized, onFullWidthPhaseChange])

    return (
      <div
        data-testid="right-pane-host"
        data-cache-key={cacheKey}
        data-width-preset={widthPreset}
        data-maximized={String(Boolean(maximized))}
        data-max-width={maxWidth}
        data-min-width={minWidth}
        data-open={String(open)}>
        <button type="button" onClick={() => onFullWidthPhaseChange?.(false)}>
          settle pane
        </button>
        <button type="button" onClick={() => onResizingChange?.(true)}>
          start resize
        </button>
        <button type="button" onClick={() => onResizingChange?.(false)}>
          stop resize
        </button>
        <button type="button" onClick={() => onLayoutAnimationComplete?.('maximized')}>
          finish layout
        </button>
        {children}
      </div>
    )
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

interface TestScope {
  firstKey: string
  firstReadiness: RightPanelReadiness
  firstHeaderMode?: 'shell' | 'content'
  firstShouldThrow?: boolean
  secondReadiness: RightPanelReadiness
}

function StatefulPanel({ panelId, scope }: RightPanelComponentProps<TestScope>) {
  const [count, setCount] = useState(0)
  if (panelId === 'first' && scope.firstShouldThrow) throw new Error('render failed')

  const counter = (
    <button type="button" onClick={() => setCount((current) => current + 1)}>
      {panelId}:{count}
    </button>
  )

  return (
    <>
      {panelId === 'first' && scope.firstHeaderMode === 'content' ? <RightPanelHeaderControls canMaximize /> : null}
      {/* Stands in for content like ClickableFilePath whose tooltip outlives the panel. */}
      {panelId === 'second' ? <Tooltip content="second-tip">{counter}</Tooltip> : counter}
    </>
  )
}

const capabilities = [
  {
    component: StatefulPanel,
    resolve: (scope) => ({
      id: 'first',
      instanceKey: scope.firstKey,
      title: 'First',
      readiness: scope.firstReadiness,
      headerMode: scope.firstHeaderMode,
      canMaximize: true
    })
  },
  {
    component: StatefulPanel,
    widthPreset: 'navigation-list',
    resolve: (scope) => ({
      id: 'second',
      instanceKey: 'second',
      title: 'Second',
      readiness: scope.secondReadiness
    })
  }
] satisfies readonly RightPanelCapability<TestScope>[]

const readyScope: TestScope = {
  firstKey: 'first',
  firstReadiness: 'ready',
  secondReadiness: 'ready'
}

function ControllerProbe() {
  const state = useRightPanelState()
  const actions = useRightPanelActions()
  const presentationMaximized = useRightPanelPresentationMaximized()
  const composerElevated = useRightPanelComposerElevated()
  return (
    <>
      <output data-testid="active-panel">{state.activePanelId ?? ''}</output>
      <output data-testid="presentation-open">{String(state.presentationOpen)}</output>
      <output data-testid="presentation-maximized">{String(presentationMaximized)}</output>
      <output data-testid="composer-elevated">{String(composerElevated)}</output>
      <button type="button" onClick={() => actions.tryOpen('first')}>
        open first
      </button>
      <button type="button" onClick={() => actions.tryOpen('second')}>
        open second
      </button>
    </>
  )
}

function Harness({
  children,
  defaultOpen = false,
  present = true,
  scope = readyScope
}: {
  children?: ReactNode
  defaultOpen?: boolean
  present?: boolean
  scope?: TestScope
}) {
  return (
    <RightPanelProvider
      capabilities={capabilities}
      scope={scope}
      defaultPanelId="first"
      defaultOpen={defaultOpen}
      present={present}>
      <ControllerProbe />
      {children}
    </RightPanelProvider>
  )
}

describe('RightPanel', () => {
  beforeEach(() => {
    commandMock.handler = undefined
  })

  it('waits for a requested pending panel instead of presenting another panel', () => {
    const scope = { ...readyScope, firstReadiness: 'pending' as const }
    const { rerender } = render(
      <Harness defaultOpen scope={scope}>
        <RightPanel />
      </Harness>
    )

    expect(screen.getByTestId('active-panel')).toHaveTextContent('')
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('false')

    rerender(
      <Harness defaultOpen scope={readyScope}>
        <RightPanel />
      </Harness>
    )

    expect(screen.getByTestId('active-panel')).toHaveTextContent('first')
    expect(screen.getByText('first:0')).toBeInTheDocument()
  })

  it('keeps a visited panel instance while switching panels', () => {
    render(
      <Harness defaultOpen>
        <RightPanel />
      </Harness>
    )
    const first = screen.getByText('first:0')
    fireEvent.click(first)
    fireEvent.click(screen.getByRole('button', { name: 'open second' }))

    expect(screen.getByText('first:1')).toBe(first)
    expect(screen.getByText('second:0')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'open first' }))
    expect(screen.getByText('first:1')).toBe(first)
  })

  it('closes a replaced instance until the user explicitly opens its replacement', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <Harness defaultOpen>
        <RightPanel />
      </Harness>
    )
    await user.click(screen.getByRole('button', { name: 'first:0' }))

    rerender(
      <Harness defaultOpen scope={{ ...readyScope, firstKey: 'replacement' }}>
        <RightPanel />
      </Harness>
    )

    expect(screen.queryByRole('button', { name: 'first:0' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'second:0' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'open first' }))
    expect(screen.getByRole('button', { name: 'first:0' })).toBeVisible()
  })

  it('closes an unavailable selection without opening another panel or reopening on recovery', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <Harness defaultOpen>
        <RightPanel />
      </Harness>
    )

    rerender(
      <Harness defaultOpen scope={{ ...readyScope, firstReadiness: 'unavailable' }}>
        <RightPanel />
      </Harness>
    )

    expect(screen.queryByRole('button', { name: 'first:0' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'second:0' })).not.toBeInTheDocument()
    rerender(
      <Harness defaultOpen>
        <RightPanel />
      </Harness>
    )
    expect(screen.queryByRole('button', { name: 'first:0' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'open second' }))
    expect(screen.getByRole('button', { name: 'second:0' })).toBeVisible()
  })

  it('keeps the selected stable instance open when another instance changes', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <Harness>
        <RightPanel />
      </Harness>
    )
    await user.click(screen.getByRole('button', { name: 'open second' }))
    await user.click(screen.getByRole('button', { name: 'second:0' }))

    rerender(
      <Harness scope={{ ...readyScope, firstKey: 'replacement' }}>
        <RightPanel />
      </Harness>
    )

    expect(screen.getByRole('button', { name: 'second:1' })).toBeVisible()
  })

  it('opens an instance created in the same batch as its selection request', async () => {
    function OpenDynamicPanel({ onCreate }: { onCreate: () => void }) {
      const actions = useRightPanelActions()
      return (
        <button
          type="button"
          onClick={() => {
            onCreate()
            actions.requestOpen('first')
          }}>
          create panel
        </button>
      )
    }
    function DynamicHarness() {
      const [created, setCreated] = useState(false)
      return (
        <RightPanelProvider capabilities={created ? capabilities : []} scope={readyScope}>
          <OpenDynamicPanel onCreate={() => setCreated(true)} />
          <RightPanel />
        </RightPanelProvider>
      )
    }
    const user = userEvent.setup()
    render(<DynamicHarness />)
    await user.click(screen.getByRole('button', { name: 'create panel' }))
    expect(screen.getByRole('button', { name: 'first:0' })).toBeVisible()
  })

  it('preserves open intent while environmental presentation is disabled', () => {
    const { rerender } = render(
      <Harness defaultOpen present={false}>
        <RightPanel />
      </Harness>
    )
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('false')

    rerender(
      <Harness defaultOpen>
        <RightPanel />
      </Harness>
    )
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('true')
  })

  it('preserves user-opened state when Activity reconnects effects', () => {
    function ActivityHarness({ visible }: { visible: boolean }) {
      return (
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <Harness />
        </Activity>
      )
    }

    const { rerender } = render(<ActivityHarness visible />)
    fireEvent.click(screen.getByRole('button', { name: 'open first' }))
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('true')

    rerender(<ActivityHarness visible={false} />)
    rerender(<ActivityHarness visible />)

    expect(screen.getByTestId('presentation-open')).toHaveTextContent('true')
  })

  it('syncs open state when defaultOpen actually changes', () => {
    const { rerender } = render(<Harness />)
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('false')

    rerender(<Harness defaultOpen />)
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('true')

    rerender(<Harness />)
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('false')
  })

  it('opens the default available panel when the parent opens without naming a panel', () => {
    const pane = (defaultOpen: boolean) => (
      <RightPanelProvider capabilities={capabilities} scope={readyScope} defaultOpen={defaultOpen}>
        <ControllerProbe />
        <RightPanelViewport />
      </RightPanelProvider>
    )
    const { rerender } = render(pane(false))

    rerender(pane(true))

    expect(screen.getByTestId('presentation-open')).toHaveTextContent('true')
    expect(screen.getByRole('button', { name: 'first:0' })).toBeVisible()
  })

  it('uses one toggle behavior for shortcuts', () => {
    render(
      <Harness>
        <RightPanelShortcut tab="first" label="First" icon={<span />} />
      </Harness>
    )
    const shortcut = screen.getByRole('button', { name: 'First' })

    fireEvent.click(shortcut)
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('true')
    fireEvent.click(shortcut)
    expect(screen.getByTestId('presentation-open')).toHaveTextContent('false')
  })

  it('registers the panel keyboard shortcut once in the viewport', () => {
    render(
      <Harness>
        <RightPanelViewport>
          <RightPanel />
        </RightPanelViewport>
      </Harness>
    )

    expect(commandMock.handler).toBeDefined()
    act(() => commandMock.handler?.())
    expect(screen.getByTestId('right-pane-host')).toHaveAttribute('data-open', 'true')
  })

  it('offers maximize only for capable panels and keeps the minimize control while maximized', () => {
    render(
      <Harness defaultOpen>
        <RightPanelViewport>
          <RightPanel />
        </RightPanelViewport>
      </Harness>
    )

    fireEvent.click(screen.getByRole('button', { name: 'common.maximize' }))
    expect(screen.getByTestId('right-pane-host')).toHaveAttribute('data-maximized', 'true')
    expect(screen.getByTestId('presentation-maximized')).toHaveTextContent('true')
    expect(screen.getByRole('button', { name: 'common.minimize' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'open second' }))
    expect(screen.getByTestId('presentation-maximized')).toHaveTextContent('true')
    expect(screen.getByRole('button', { name: 'common.minimize' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'common.minimize' }))
    expect(screen.getByTestId('right-pane-host')).toHaveAttribute('data-maximized', 'false')
    expect(screen.getByTestId('presentation-maximized')).toHaveTextContent('false')
    expect(screen.queryByRole('button', { name: 'common.maximize' })).toBeNull()
  })

  it('drops tooltips anchored in a panel hidden by switching to another panel', () => {
    render(
      <Harness defaultOpen>
        <RightPanel />
      </Harness>
    )

    fireEvent.click(screen.getByRole('button', { name: 'open second' }))
    const findSecondTip = () =>
      screen.getAllByTestId('tooltip-trigger').find((node) => node.getAttribute('data-content') === 'second-tip')
    expect(findSecondTip()).not.toHaveAttribute('data-disabled')

    fireEvent.click(screen.getByRole('button', { name: 'open first' }))
    expect(screen.getByTestId('active-panel')).toHaveTextContent('first')
    // The second panel's subtree stays mounted but Activity-hidden (display:none). A tooltip
    // open over it never sees the leave events that would close it and Radix parks its content
    // at the viewport origin, so the deactivated surface must disable it at once.
    expect(findSecondTip()).toHaveAttribute('data-disabled', 'true')
  })

  it('keeps unified header controls available without adding a fallback title when content fails', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      render(
        <Harness defaultOpen scope={{ ...readyScope, firstHeaderMode: 'content', firstShouldThrow: true }}>
          <div role="toolbar" aria-label="Resource tabs">
            <RightPanelHeaderControls canMaximize />
          </div>
          <RightPanelViewport>
            <RightPanel />
          </RightPanelViewport>
        </Harness>
      )
      expect(screen.getByRole('alert')).toHaveTextContent('render error')
      expect(screen.queryByTestId('shell-tab-list')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'common.maximize' }))
      expect(screen.getByTestId('right-pane-host')).toHaveAttribute('data-maximized', 'true')
      fireEvent.click(screen.getByRole('button', { name: 'common.close_sidebar' }))
      expect(screen.getByTestId('right-pane-host')).toHaveAttribute('data-open', 'false')
    } finally {
      consoleError.mockRestore()
    }
  })

  it('forwards a changed browser preset without closing or remounting the pane', () => {
    const browserCapabilities = [{ ...capabilities[0], widthPreset: 'browser' as const }, capabilities[1]]
    const view = (browser: boolean) => (
      <RightPanelProvider capabilities={browser ? browserCapabilities : capabilities} scope={readyScope} defaultOpen>
        <RightPanelViewport>
          <RightPanel />
        </RightPanelViewport>
      </RightPanelProvider>
    )
    const { rerender } = render(view(true))
    const host = screen.getByTestId('right-pane-host')
    expect(host).toHaveAttribute('data-width-preset', 'browser')
    fireEvent.click(screen.getByRole('button', { name: 'first:0' }))
    rerender(view(false))
    expect(host).toHaveAttribute('data-width-preset', 'inspector')
    expect(host).toHaveAttribute('data-open', 'true')
    expect(screen.getByRole('button', { name: 'first:1' })).toBeInTheDocument()
  })

  it('rejects duplicate panel ids', () => {
    const duplicateCapabilities = [capabilities[0], capabilities[0]]
    vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() =>
      render(
        <RightPanelProvider capabilities={duplicateCapabilities} scope={readyScope}>
          content
        </RightPanelProvider>
      )
    ).toThrow('Duplicate right-panel id: first')
  })

  it('exposes toggleMaximized and minimizes cleanly when active entry sets canMaximize to false', () => {
    const toggleableCapabilities: RightPanelCapability<TestScope>[] = [
      capabilities[0],
      {
        component: capabilities[0].component,
        resolve: (scope) => ({
          id: 'restricted',
          instanceKey: `restricted:${scope.firstKey}`,
          title: 'Restricted Panel',
          readiness: 'ready',
          canMaximize: false
        })
      }
    ]

    function MaxProbe() {
      const state = useRightPanelState()
      const actions = useRightPanelActions()
      return (
        <>
          <output data-testid="probe-maximized">{String(state.presentationMaximized)}</output>
          <output data-testid="probe-entry-key">{actions.getEntryIdentity?.('first')?.instanceKey ?? ''}</output>
          <button type="button" onClick={() => actions.toggleMaximized()}>
            toggle max
          </button>
          <button type="button" onClick={() => actions.tryOpen('restricted')}>
            open restricted
          </button>
        </>
      )
    }

    render(
      <RightPanelProvider capabilities={toggleableCapabilities} scope={readyScope} defaultOpen defaultPanelId="first">
        <MaxProbe />
        <RightPanelViewport>
          <RightPanel />
        </RightPanelViewport>
      </RightPanelProvider>
    )

    expect(screen.getByTestId('probe-entry-key')).toHaveTextContent('first')
    fireEvent.click(screen.getByRole('button', { name: 'toggle max' }))
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')

    fireEvent.click(screen.getByRole('button', { name: 'open restricted' }))
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('false')
  })

  it('restores a maximized pane to docked when tryOpen passes dock: true', () => {
    function DockProbe() {
      const state = useRightPanelState()
      const actions = useRightPanelActions()
      return (
        <>
          <output data-testid="dock-active">{state.activePanelId ?? ''}</output>
          <output data-testid="dock-maximized">{String(state.presentationMaximized)}</output>
          <button type="button" onClick={() => actions.toggleMaximized()}>
            toggle max
          </button>
          <button type="button" onClick={() => actions.tryOpen('first', { userInitiated: true, dock: true })}>
            open docked
          </button>
        </>
      )
    }

    render(
      <RightPanelProvider capabilities={capabilities} scope={readyScope} defaultOpen defaultPanelId="first">
        <DockProbe />
        <RightPanelViewport>
          <RightPanel />
        </RightPanelViewport>
      </RightPanelProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'toggle max' }))
    expect(screen.getByTestId('dock-maximized')).toHaveTextContent('true')

    fireEvent.click(screen.getByRole('button', { name: 'open docked' }))
    expect(screen.getByTestId('dock-maximized')).toHaveTextContent('false')
    expect(screen.getByTestId('dock-active')).toHaveTextContent('first')
  })

  it('keeps RightPanelActions referentially stable and tracks isPresentationEnabled across panel state changes', () => {
    const seenActions: ReturnType<typeof useRightPanelActions>[] = []
    let consumerRenders = 0
    let latestActions: ReturnType<typeof useRightPanelActions> | undefined

    const ActionsOnlyConsumer = memo(function ActionsOnlyConsumer() {
      const actions = useRightPanelActions()
      consumerRenders += 1
      seenActions.push(actions)
      latestActions = actions
      return (
        <button type="button" onClick={() => actions.toggleMaximized()}>
          toggle max
        </button>
      )
    })

    const view = (present: boolean) => (
      <RightPanelProvider
        capabilities={capabilities}
        scope={readyScope}
        defaultOpen
        defaultPanelId="first"
        present={present}>
        <ActionsOnlyConsumer />
        <RightPanelViewport>
          <RightPanel />
        </RightPanelViewport>
      </RightPanelProvider>
    )

    const { rerender } = render(view(true))
    expect(latestActions?.isPresentationEnabled?.()).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'toggle max' }))
    fireEvent.click(screen.getByRole('button', { name: 'finish layout' }))
    fireEvent.click(screen.getByRole('button', { name: 'start resize' }))
    fireEvent.click(screen.getByRole('button', { name: 'stop resize' }))
    fireEvent.click(screen.getByRole('button', { name: 'settle pane' }))

    rerender(view(false))
    expect(latestActions?.isPresentationEnabled?.()).toBe(false)

    rerender(view(true))
    expect(latestActions?.isPresentationEnabled?.()).toBe(true)

    expect(consumerRenders).toBe(1)
    expect(seenActions.every((entry) => Object.is(entry, seenActions[0]))).toBe(true)
  })
})
