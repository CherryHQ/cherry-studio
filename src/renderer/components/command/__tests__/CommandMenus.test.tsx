import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useRef, useState } from 'react'
import type ReactType from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fixture } from '@renderer/services/command/__tests__/fixtures'

const { loggerErrorMock, loggerWarnMock, preferenceValues, showNativePopupMenuMock } = vi.hoisted(() => ({
  loggerErrorMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  preferenceValues: {
    'menu.presentation_mode': 'native'
  } as Record<string, unknown>,
  showNativePopupMenuMock: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: loggerErrorMock,
      warn: loggerWarnMock
    })
  }
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => [preferenceValues[key] ?? false, vi.fn()],
  useMultiplePreferences: () => [{ ...preferenceValues }, vi.fn()]
}))

vi.mock('@renderer/utils/platform', () => ({
  isMac: true,
  platform: 'darwin'
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', async () => {
  const { KeyboardLayerProvider } = await import('@cherrystudio/ui/components/primitives/keyboard-layer')
  const React = require('react') as typeof ReactType
  const MenuOpenContext = React.createContext<((open: boolean) => void) | null>(null)

  return {
    KeyboardLayerProvider,
    ContextMenu: ({
      children,
      open,
      onOpenChange
    }: {
      children: React.ReactNode
      open?: boolean
      onOpenChange?: (open: boolean) => void
    }) => (
      <MenuOpenContext value={onOpenChange ?? null}>
        <div data-testid="context-menu-root" data-state={open ? 'open' : 'closed'}>
          {children}
          <button type="button" data-testid="cancel-open-menu" onClick={() => onOpenChange?.(false)} />
        </div>
      </MenuOpenContext>
    ),
    ContextMenuTrigger: ({
      children,
      onContextMenu
    }: {
      children: React.ReactNode
      onContextMenu?: React.MouseEventHandler
    }) => {
      const onOpenChange = React.use(MenuOpenContext)
      const handleContextMenu = (e: React.MouseEvent) => {
        onContextMenu?.(e)
        if (!e.defaultPrevented) {
          onOpenChange?.(true)
        }
      }
      return <span onContextMenu={handleContextMenu}>{children}</span>
    },
    ContextMenuContent: ({
      children,
      onCloseAutoFocus,
      ...props
    }: React.ComponentProps<'div'> & { onCloseAutoFocus?: (event: Event) => void }) => {
      const [contentNode, setContentNode] = React.useState<HTMLDivElement | null>(null)
      React.useEffect(() => {
        if (!contentNode || !onCloseAutoFocus) return
        contentNode.addEventListener('focusScope.autoFocusOnUnmount', onCloseAutoFocus)
        return () => contentNode.removeEventListener('focusScope.autoFocusOnUnmount', onCloseAutoFocus)
      }, [contentNode, onCloseAutoFocus])
      return (
        <div data-testid="menu-content" ref={setContentNode} {...props}>
          {children}
        </div>
      )
    },
    ContextMenuSeparator: () => <hr />,
    ContextMenuSub: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ContextMenuSubContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ContextMenuSubTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ContextMenuCheckboxItem: ({
      children,
      disabled,
      onCheckedChange
    }: {
      children: React.ReactNode
      disabled?: boolean
      onCheckedChange?: () => void
    }) => (
      <button type="button" disabled={disabled} onClick={onCheckedChange}>
        {children}
      </button>
    ),
    ContextMenuItem: ({
      children,
      disabled,
      onSelect
    }: {
      children: React.ReactNode
      disabled?: boolean
      onSelect?: () => void
    }) => (
      <button type="button" disabled={disabled} onClick={onSelect}>
        {children}
      </button>
    ),
    ContextMenuItemContent: ({
      children,
      icon,
      shortcut
    }: {
      children: React.ReactNode
      icon?: React.ReactNode
      shortcut?: string
    }) => (
      <span>
        {icon}
        <span>{children}</span>
        {shortcut ? <span>{shortcut}</span> : null}
      </span>
    ),

    DropdownMenu: ({
      children,
      open,
      onOpenChange
    }: {
      children: React.ReactNode
      open?: boolean
      onOpenChange?: (open: boolean) => void
    }) => (
      <MenuOpenContext value={onOpenChange ?? null}>
        <div data-testid="dropdown-menu-root" data-state={open ? 'open' : 'closed'}>
          {children}
          <button type="button" data-testid="cancel-open-menu" onClick={() => onOpenChange?.(false)} />
        </div>
      </MenuOpenContext>
    ),
    DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => {
      const onOpenChange = React.use(MenuOpenContext)
      const handleClick = () => {
        onOpenChange?.(true)
      }
      return <span onClick={handleClick}>{children}</span>
    },
    DropdownMenuContent: ({
      children,
      onCloseAutoFocus
    }: {
      children: React.ReactNode
      onCloseAutoFocus?: () => void
    }) => (
      <div data-testid="dropdown-menu-content">
        {children}
        <button type="button" data-testid="dropdown-menu-close-complete" onClick={onCloseAutoFocus} />
      </div>
    ),
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    DropdownMenuSubContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    DropdownMenuSubTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    DropdownMenuCheckboxItem: ({
      children,
      disabled,
      onCheckedChange
    }: {
      children: React.ReactNode
      disabled?: boolean
      onCheckedChange?: () => void
    }) => (
      <button type="button" disabled={disabled} onClick={onCheckedChange}>
        {children}
      </button>
    ),
    DropdownMenuItem: ({
      children,
      disabled,
      onSelect
    }: {
      children: React.ReactNode
      disabled?: boolean
      onSelect?: () => void
    }) => (
      <button type="button" disabled={disabled} onClick={onSelect}>
        {children}
      </button>
    ),
    Tooltip: ({ children, content }: { children: React.ReactNode; content?: React.ReactNode }) => (
      <span data-testid="mock-tooltip" data-content={typeof content === 'string' ? content : undefined}>
        {children}
      </span>
    ),
    ScrollArea: MockCherrystudioUI.ScrollArea
  }
})

import { useCommandHandler } from '@renderer/hooks/command'
import { commandService } from '@renderer/services/command'

import { CommandContextKeyProvider } from '../CommandContextKeyProvider'
import { CommandFocusScope } from '../CommandFocusScope'
import { CommandContextMenu, type MenuAction, CommandPopupMenu } from '../CommandMenus'
import { CommandProvider } from '../CommandProvider'

function RegisteredTopicCreate({ onExecute }: { onExecute: () => void }) {
  useCommandHandler('topic.create', onExecute)
  return null
}

function renderMenu({
  contributions = [],
  onExecute = vi.fn(),
  onOpenChange,
  resolveContributions,
  pendingContributions,
  location = 'chat.input.tools.context'
}: {
  contributions?: readonly MenuAction[]
  onExecute?: () => void
  onOpenChange?: (open: boolean) => void
  resolveContributions?: (event: ReactMouseEvent) => readonly MenuAction[] | PromiseLike<readonly MenuAction[]>
  pendingContributions?: readonly MenuAction[]
  location?: Parameters<typeof CommandContextMenu>[0]['location']
} = {}) {
  return render(
    <CommandContextKeyProvider>
      <CommandProvider>
        <RegisteredTopicCreate onExecute={onExecute} />
        <CommandContextMenu
          location={location}
          contributions={contributions}
          pendingContributions={pendingContributions}
          onOpenChange={onOpenChange}
          resolveContributions={resolveContributions}>
          <button type="button">trigger</button>
        </CommandContextMenu>
      </CommandProvider>
    </CommandContextKeyProvider>
  )
}

function NativeMenuSurface({
  name,
  active = true,
  popup = false,
  resolveContributions,
  onSelect = () => {}
}: {
  name: string
  active?: boolean
  popup?: boolean
  resolveContributions?: Parameters<typeof CommandContextMenu>[0]['resolveContributions']
  onSelect?: () => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  return (
    <CommandFocusScope rootRef={rootRef} active={active}>
      <div ref={rootRef}>
        <NativeMenuActions name={name} />
        {popup ? (
          <CommandPopupMenu
            location="chat.input.tools.context"
            contributions={[{ type: 'command', id: 'custom', label: 'Custom', run: onSelect }]}>
            <button type="button">Open {name}</button>
          </CommandPopupMenu>
        ) : (
          <CommandContextMenu
            location="chat.input.tools.context"
            resolveContributions={resolveContributions}
            contributions={[{ type: 'command', id: 'custom', label: 'Custom', run: onSelect }]}>
            <button type="button">Open {name}</button>
          </CommandContextMenu>
        )}
      </div>
    </CommandFocusScope>
  )
}

function NativeMenuActions({ name }: { name: string }) {
  const [count, setCount] = useState(0)
  useCommandHandler('topic.create', () => setCount((value) => value + 1))
  return <output aria-label={`${name} actions`}>{count}</output>
}

function NativeTargetActions({ target, onExecute }: { target: string; onExecute: (target: string) => void }) {
  const execute = useCallback(() => onExecute(target), [onExecute, target])
  useCommandHandler('topic.create', execute)
  return null
}

function NativeTargetMenu({ target, onExecute }: { target: string; onExecute: (target: string) => void }) {
  const rootRef = useRef<HTMLDivElement>(null)
  return (
    <CommandFocusScope rootRef={rootRef}>
      <div ref={rootRef}>
        <NativeTargetActions target={target} onExecute={onExecute} />
        <CommandPopupMenu location="chat.input.tools.context">
          <button type="button">Open {target}</button>
        </CommandPopupMenu>
      </div>
    </CommandFocusScope>
  )
}

function MenuProviders({ children }: { children: ReactNode }) {
  return (
    <CommandContextKeyProvider>
      <CommandProvider>{children}</CommandProvider>
    </CommandContextKeyProvider>
  )
}

function pressCreate(target: HTMLElement) {
  fireEvent.keyDown(target, { key: 'n', code: 'KeyN', metaKey: true })
}

describe('CommandContextMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    preferenceValues['menu.presentation_mode'] = 'native'
    window.api = {
      ipcApi: {
        request: async (_route: string, input: any) => ({
          ok: true,
          data: await showNativePopupMenuMock(input.model, input.anchor)
        })
      }
    } as never
  })

  afterEach(() => {
    cleanup()
  })

  it('rejects a native action when its resource is replaced before selection', async () => {
    const run = vi.fn()
    const result = Promise.withResolvers<{ type: 'custom'; id: string }>()
    showNativePopupMenuMock.mockReturnValueOnce(result.promise)
    const row = (resourceId: string) => (
      <MenuProviders>
        <CommandContextMenu
          location="resource.context"
          target={{ resourceId }}
          contributions={[{ type: 'command', id: 'rename', label: 'Rename', run: () => run(resourceId) }]}>
          <button type="button">row</button>
        </CommandContextMenu>
      </MenuProviders>
    )
    const view = render(row('a'))
    fireEvent.contextMenu(screen.getByText('row'))
    await waitFor(() => expect(showNativePopupMenuMock).toHaveBeenCalledOnce())
    view.rerender(row('b'))
    await act(async () => result.resolve({ type: 'custom', id: 'rename' }))
    expect(run).not.toHaveBeenCalled()
  })

  it('orders view, built-in and plugin commands together and dispatches through the owning view', async ({
    onTestFinished
  }) => {
    onTestFinished(
      fixture.menu('chat.input.tools.context', {
        type: 'command',
        command: 'plugin.demo.before',
        label: 'First',
        group: 'chat',
        order: 1
      })
    )
    const run = vi.fn()
    showNativePopupMenuMock.mockResolvedValueOnce({ type: 'custom', id: 'chat.inspect' })
    renderMenu({
      contributions: [{ type: 'command', id: 'chat.inspect', label: 'Inspect', group: 'chat', order: 5, run }]
    })
    fireEvent.contextMenu(screen.getByText('trigger'))
    await waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(showNativePopupMenuMock.mock.calls[0][0].items).toMatchObject([
      { type: 'custom', label: 'First' },
      { type: 'custom', label: 'Inspect' },
      { type: 'command', command: 'topic.create' }
    ])
  })

  it('keeps the focused command executable when a plugin joins its Cherry menu group', async ({ onTestFinished }) => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    onTestFinished(
      fixture.menu('chat.input.tools.context', {
        type: 'command',
        command: 'plugin.demo.before',
        label: 'First',
        group: 'chat',
        order: 1
      })
    )
    const onExecute = vi.fn()
    renderMenu({ onExecute })
    fireEvent.contextMenu(screen.getByText('trigger'))
    const content = screen.getByTestId('menu-content')
    expect(content.querySelector('button')).toHaveTextContent('First')
    expect(content.querySelector('hr')).toBeNull()
    fireEvent.click(screen.getByText('settings.shortcuts.new_topic'))
    act(() => {
      content.dispatchEvent(new CustomEvent('focusScope.autoFocusOnUnmount'))
    })
    await waitFor(() => expect(onExecute).toHaveBeenCalledOnce())
  })

  it('opens a lazy resource menu for a newly registered contribution, retaining content until autofocus', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const run = vi.fn()
    const dispose = fixture.command('plugin.demo.copy', run)
    renderMenu({ location: 'resource.context', resolveContributions: () => [] })
    const remove = fixture.menu('resource.context', {
      type: 'command',
      command: 'plugin.demo.copy',
      label: 'Copy item',
      iconKey: 'copy',
      checked: true,
      shortcutLabel: 'Alt+C'
    })
    try {
      fireEvent.contextMenu(screen.getByText('trigger'))
      const button = screen.getByText('Copy item').closest('button')
      expect(button?.querySelector('svg')).toBeTruthy()
      expect(button).toHaveTextContent('Alt+C')
      fireEvent.click(screen.getByText('Copy item'))
      expect(screen.getByTestId('context-menu-root')).toHaveAttribute('data-state', 'closed')
      const content = screen.getByTestId('menu-content')
      act(() => {
        content.dispatchEvent(new CustomEvent('focusScope.autoFocusOnUnmount'))
      })
      expect(screen.queryByText('Copy item')).toBeNull()
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    } finally {
      act(() => remove())
      dispose()
    }
  })

  it('waits for the closing focus scope before opening a view-owned rename dialog', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const run = vi.fn()
    const release = commandService.registerView('rename-row', run, ['topic.rename'])
    try {
      render(
        <MenuProviders>
          <CommandContextMenu
            location="topic.context"
            target={{ viewId: 'rename-row' }}
            contributions={[{ type: 'command', command: 'topic.rename', label: 'Rename' }]}>
            <button type="button">Topic</button>
          </CommandContextMenu>
        </MenuProviders>
      )
      fireEvent.contextMenu(screen.getByText('Topic'))
      fireEvent.click(screen.getByText('Rename'))
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      expect(run).not.toHaveBeenCalled()
      const content = screen.getByTestId('menu-content')
      act(() => {
        content.dispatchEvent(new CustomEvent('focusScope.autoFocusOnUnmount'))
      })
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    } finally {
      release()
    }
  })

  it('opens a popup with only a registered contribution and dispatches to the matching host view', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const run = vi.fn()
    const dispose = commandService.registerView('topic-row', run, ['topic.rename'])
    const remove = fixture.menu('topic.context', {
      type: 'command',
      command: 'topic.rename',
      label: 'Rename topic'
    })
    try {
      render(
        <MenuProviders>
          <CommandPopupMenu
            location="topic.context"
            target={{ viewId: 'topic-row', topicId: 'a' }}
            resolveContributions={() => []}>
            <button type="button">Show</button>
          </CommandPopupMenu>
        </MenuProviders>
      )
      fireEvent.click(screen.getByText('Show'))
      fireEvent.click(screen.getByText('Rename topic'))
      await waitFor(() =>
        expect(run).toHaveBeenCalledWith('topic.rename', { viewId: 'topic-row', topicId: 'a' }, undefined)
      )
    } finally {
      act(() => remove())
      dispose()
    }
  })

  it('projects live row overlays only while open, including commands registered after mount', async ({
    onTestFinished
  }) => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const run = vi.fn()
    onTestFinished(commandService.registerView('row', run, ['inspect']))
    const resolve = vi.fn(() => [
      { type: 'command' as const, command: 'inspect', label: 'Inspect', when: 'row.selected', args: { tab: 2 } }
    ])
    render(
      <MenuProviders>
        <CommandPopupMenu
          location="agent.message.footer"
          target={{ viewId: 'row', messageId: 'row' }}
          overlay={{ 'row.selected': true }}
          contributions={[{ type: 'dynamic', resolve }]}>
          <button type="button">More</button>
        </CommandPopupMenu>
      </MenuProviders>
    )
    expect(resolve).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('More'))
    let remove = () => {}
    act(() => {
      remove = fixture.menu('agent.message.footer', {
        type: 'command',
        command: 'inspect',
        label: 'Dynamic',
        precondition: 'ready'
      })
    })
    expect(screen.getByText('Dynamic').closest('button')).toBeDisabled()
    act(() => remove())
    expect(screen.queryByText('Dynamic')).toBeNull()
    fireEvent.click(screen.getByText('Inspect'))
    await waitFor(() => expect(run).toHaveBeenCalledWith('inspect', { viewId: 'row', messageId: 'row' }, { tab: 2 }))
  })

  it('keeps targets in the renderer while native choices sharing a command dispatch distinct arguments', async ({
    onTestFinished
  }) => {
    const run = vi.fn()
    onTestFinished(commandService.registerView('row', run, ['fork']))
    showNativePopupMenuMock.mockImplementationOnce((model) => {
      expect(model.location).toBe('agent.session.context')
      expect(model.items[0].children[1]).toMatchObject({ type: 'custom', label: 'Copy' })
      expect(JSON.stringify(model)).not.toContain('session-id')
      return { type: 'custom', id: model.items[0].children[1].id }
    })
    render(
      <MenuProviders>
        <CommandContextMenu
          location="agent.session.context"
          target={{ viewId: 'row', sessionId: 'session-id' }}
          contributions={[
            {
              type: 'submenu',
              label: 'Fork',
              submenu: 'agent.session.forkTargets',
              children: [
                { type: 'command', label: 'Here', command: 'fork', args: 1 },
                { type: 'command', label: 'Copy', command: 'fork', args: 2 }
              ]
            }
          ]}>
          <button type="button">Session</button>
        </CommandContextMenu>
      </MenuProviders>
    )
    fireEvent.contextMenu(screen.getByText('Session'))
    await waitFor(() => expect(run).toHaveBeenCalledWith('fork', { viewId: 'row', sessionId: 'session-id' }, 2))
  })
  it('captures the native menu owner and blocks other scopes until the menu closes', async () => {
    const result = Promise.withResolvers<{ type: 'command'; command: 'topic.create' }>()
    showNativePopupMenuMock.mockReturnValueOnce(result.promise)
    render(
      <MenuProviders>
        <NativeMenuSurface name="A" />
        <NativeMenuSurface name="B" />
      </MenuProviders>
    )
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open A' }))
    await waitFor(() => expect(showNativePopupMenuMock).toHaveBeenCalledOnce())
    const second = screen.getByRole('button', { name: 'Open B' })
    second.focus()
    pressCreate(second)
    expect(screen.getByLabelText('B actions')).toHaveTextContent('0')

    await act(async () => result.resolve({ type: 'command', command: 'topic.create' }))
    expect(screen.getByLabelText('A actions')).toHaveTextContent('1')
    expect(screen.getByLabelText('B actions')).toHaveTextContent('0')
    pressCreate(second)
    expect(screen.getByLabelText('B actions')).toHaveTextContent('1')
  })

  it('refuses an old native result after the origin handler changes its business target', async () => {
    const result = Promise.withResolvers<{ type: 'command'; command: 'topic.create' }>()
    const onExecute = vi.fn()
    showNativePopupMenuMock.mockReturnValueOnce(result.promise)
    const tree = (target: string) => (
      <MenuProviders>
        <NativeTargetMenu target={target} onExecute={onExecute} />
      </MenuProviders>
    )
    const { rerender } = render(tree('A'))
    fireEvent.click(screen.getByRole('button', { name: 'Open A' }))
    rerender(tree('B'))
    await act(async () => result.resolve({ type: 'command', command: 'topic.create' }))
    expect(onExecute).not.toHaveBeenCalled()
    pressCreate(screen.getByRole('button', { name: 'Open B' }))
    expect(onExecute).toHaveBeenCalledWith('B')
  })

  it('keeps a captured stable callback valid through an unrelated parent rerender', async () => {
    const result = Promise.withResolvers<{ type: 'command'; command: 'topic.create' }>()
    const onExecute = vi.fn()
    showNativePopupMenuMock.mockReturnValueOnce(result.promise)
    const tree = (revision: number) => (
      <MenuProviders>
        <div data-revision={revision}>
          <NativeTargetMenu target="A" onExecute={onExecute} />
        </div>
      </MenuProviders>
    )
    const { rerender } = render(tree(0))
    fireEvent.click(screen.getByRole('button', { name: 'Open A' }))
    rerender(tree(1))
    await act(async () => result.resolve({ type: 'command', command: 'topic.create' }))
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('A')
  })

  it('opens its keyboard boundary before asynchronous menu actions resolve', async () => {
    const items = Promise.withResolvers<readonly MenuAction[]>()
    showNativePopupMenuMock.mockResolvedValueOnce(null)
    render(
      <MenuProviders>
        <NativeMenuSurface name="A" resolveContributions={() => items.promise} />
      </MenuProviders>
    )
    const trigger = screen.getByRole('button', { name: 'Open A' })
    fireEvent.contextMenu(trigger)
    pressCreate(trigger)
    expect(screen.getByLabelText('A actions')).toHaveTextContent('0')
    await act(async () => items.resolve([]))
    pressCreate(trigger)
    expect(screen.getByLabelText('A actions')).toHaveTextContent('1')
  })

  it.each(['command', 'custom'] as const)('rejects a %s result from an inactive origin', async (type) => {
    const result = Promise.withResolvers<
      { type: 'command'; command: 'topic.create' } | { type: 'custom'; id: 'custom' }
    >()
    const onSelect = vi.fn()
    showNativePopupMenuMock.mockReturnValueOnce(result.promise)
    const tree = (active: boolean) => (
      <MenuProviders>
        <NativeMenuSurface name="A" active={active} onSelect={onSelect} />
      </MenuProviders>
    )
    const { rerender } = render(tree(true))
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open A' }))
    await waitFor(() => expect(showNativePopupMenuMock).toHaveBeenCalledOnce())
    rerender(tree(false))
    await act(async () =>
      result.resolve(type === 'command' ? { type, command: 'topic.create' } : { type, id: 'custom' })
    )
    expect(screen.getByLabelText('A actions')).toHaveTextContent('0')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('releases a native boundary on unmount and ignores its later result', async () => {
    const result = Promise.withResolvers<{ type: 'custom'; id: 'custom' }>()
    const onSelect = vi.fn()
    showNativePopupMenuMock.mockReturnValueOnce(result.promise)
    const tree = (showA: boolean) => (
      <MenuProviders>
        {showA && <NativeMenuSurface name="A" onSelect={onSelect} />}
        <NativeMenuSurface name="B" />
      </MenuProviders>
    )
    const { rerender } = render(tree(true))
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open A' }))
    await waitFor(() => expect(showNativePopupMenuMock).toHaveBeenCalledOnce())
    rerender(tree(false))
    pressCreate(screen.getByRole('button', { name: 'Open B' }))
    expect(screen.getByLabelText('B actions')).toHaveTextContent('1')
    await act(async () => result.resolve({ type: 'custom', id: 'custom' }))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('supersedes native popup requests without releasing the current boundary', async () => {
    const first = Promise.withResolvers<{ type: 'command'; command: 'topic.create' }>()
    const second = Promise.withResolvers<{ type: 'command'; command: 'topic.create' }>()
    showNativePopupMenuMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    render(
      <MenuProviders>
        <NativeMenuSurface name="A" popup />
      </MenuProviders>
    )
    const trigger = screen.getByRole('button', { name: 'Open A' })
    fireEvent.click(trigger)
    fireEvent.click(trigger)
    await act(async () => first.resolve({ type: 'command', command: 'topic.create' }))
    pressCreate(trigger)
    expect(screen.getByLabelText('A actions')).toHaveTextContent('0')
    await act(async () => second.resolve({ type: 'command', command: 'topic.create' }))
    expect(screen.getByLabelText('A actions')).toHaveTextContent('1')
    pressCreate(trigger)
    expect(screen.getByLabelText('A actions')).toHaveTextContent('2')
  })

  it.each(['cancel', 'failure'] as const)('releases a native popup boundary after %s', async (outcome) => {
    const result = Promise.withResolvers<null>()
    showNativePopupMenuMock.mockReturnValueOnce(result.promise)
    render(
      <MenuProviders>
        <NativeMenuSurface name="A" popup />
      </MenuProviders>
    )
    const trigger = screen.getByRole('button', { name: 'Open A' })
    fireEvent.click(trigger)
    pressCreate(trigger)
    expect(screen.getByLabelText('A actions')).toHaveTextContent('0')
    await act(async () => {
      if (outcome === 'cancel') result.resolve(null)
      else result.reject(new Error('native popup failed'))
    })
    pressCreate(trigger)
    expect(screen.getByLabelText('A actions')).toHaveTextContent('1')
  })

  it('passes command and menu actions to the native menu and runs the selected view action', async () => {
    const onSelect = vi.fn()
    showNativePopupMenuMock.mockResolvedValueOnce({ type: 'custom', id: 'tool:web-search' })

    renderMenu({
      contributions: [{ type: 'command', id: 'tool:web-search', label: 'Web Search', checked: true, run: onSelect }]
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    await waitFor(() => {
      expect(showNativePopupMenuMock).toHaveBeenCalledWith(
        expect.objectContaining({
          location: 'chat.input.tools.context',
          items: expect.arrayContaining([
            expect.objectContaining({ type: 'command', command: 'topic.create' }),
            expect.objectContaining({ type: 'custom', id: 'tool:web-search', checked: true })
          ])
        }),
        expect.any(Object)
      )
      expect(onSelect).toHaveBeenCalledOnce()
    })
  })

  it('prevents the close focus-restore when focus is held outside the menu', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    renderMenu({
      contributions: [{ type: 'command', id: 'notes.rename', label: 'Rename', run: vi.fn() }],
      location: 'resource.context'
    })
    fireEvent.contextMenu(screen.getByText('trigger'))
    render(<input aria-label="external-target" />)
    const external = screen.getByLabelText<HTMLInputElement>('external-target')
    external.focus()

    const content = screen.getByTestId('menu-content')
    const event = new CustomEvent('focusScope.autoFocusOnUnmount', { cancelable: true, bubbles: false })
    content.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
  })

  it('keeps the default close focus-restore when focus stays inside the menu', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    renderMenu({
      contributions: [{ type: 'command', id: 'notes.rename', label: 'Rename', run: vi.fn() }],
      location: 'resource.context'
    })
    fireEvent.contextMenu(screen.getByText('trigger'))
    screen.getByRole('button', { name: 'Rename' }).focus()

    const content = screen.getByTestId('menu-content')
    const event = new CustomEvent('focusScope.autoFocusOnUnmount', { cancelable: true, bubbles: false })
    content.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(false)
  })

  it('runs submenu actions selected from the native menu result', async () => {
    const onSelect = vi.fn()
    showNativePopupMenuMock.mockResolvedValueOnce({ type: 'custom', id: 'topic:copy:markdown' })

    renderMenu({
      contributions: [
        {
          type: 'submenu',
          id: 'topic:copy',
          label: 'Copy',
          children: [{ type: 'command', id: 'topic:copy:markdown', label: 'Markdown', run: onSelect }]
        }
      ]
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    await waitFor(() => {
      expect(showNativePopupMenuMock).toHaveBeenCalledWith(
        expect.objectContaining({
          items: expect.arrayContaining([
            expect.objectContaining({
              type: 'submenu',
              label: 'Copy',
              children: [expect.objectContaining({ type: 'custom', id: 'topic:copy:markdown' })]
            })
          ])
        }),
        expect.any(Object)
      )
      expect(onSelect).toHaveBeenCalledOnce()
    })
  })

  it('executes renderer commands selected from the native menu result', async () => {
    const onExecute = vi.fn()
    showNativePopupMenuMock.mockResolvedValueOnce({ type: 'command', command: 'topic.create' })

    renderMenu({ onExecute })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    await waitFor(() => {
      expect(onExecute).toHaveBeenCalledOnce()
    })
  })

  it('triggers onOpenChange around native context menus', async () => {
    const onOpenChange = vi.fn()
    showNativePopupMenuMock.mockResolvedValueOnce(null)

    renderMenu({
      location: 'resource.context',
      onOpenChange,
      contributions: [{ type: 'command', id: 'tool:branch', label: 'Branch', run: vi.fn() }]
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    expect(onOpenChange).toHaveBeenCalledWith(true)

    await waitFor(() => {
      expect(showNativePopupMenuMock).toHaveBeenCalled()
      expect(onOpenChange).toHaveBeenLastCalledWith(false)
    })
  })

  it('uses event-time menu actions for native menus', async () => {
    const onSelect = vi.fn()
    showNativePopupMenuMock.mockResolvedValueOnce({ type: 'custom', id: 'tool:fresh' })

    renderMenu({
      contributions: [{ type: 'command', id: 'tool:stale', label: 'Stale', run: vi.fn() }],
      resolveContributions: () => [{ type: 'command', id: 'tool:fresh', label: 'Fresh', run: onSelect }]
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    await waitFor(() => {
      expect(showNativePopupMenuMock).toHaveBeenCalledWith(
        expect.objectContaining({
          items: expect.arrayContaining([expect.objectContaining({ type: 'custom', id: 'tool:fresh' })])
        }),
        expect.any(Object)
      )
      expect(onSelect).toHaveBeenCalledOnce()
    })
  })

  it('resolves action shortcutCommand before showing native menus', async () => {
    showNativePopupMenuMock.mockResolvedValueOnce(undefined)

    renderMenu({
      contributions: [
        {
          type: 'command',
          id: 'topic:rename',
          label: 'Rename Topic',
          shortcutCommand: 'topic.create',
          run: vi.fn()
        }
      ]
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    await waitFor(() => {
      expect(showNativePopupMenuMock).toHaveBeenCalledWith(
        expect.objectContaining({
          items: expect.arrayContaining([
            expect.objectContaining({
              type: 'custom',
              id: 'topic:rename',
              shortcutLabel: '⌘N',
              accelerator: 'CommandOrControl+N'
            })
          ])
        }),
        expect.any(Object)
      )
    })

    try {
      preferenceValues['topic.create'] = { binding: ['CommandOrControl', 'N'], enabled: false }
      cleanup()
      showNativePopupMenuMock.mockResolvedValueOnce(undefined)
      renderMenu({
        contributions: [
          {
            type: 'command',
            id: 'topic:rename',
            label: 'Rename Topic',
            shortcutCommand: 'topic.create',
            run: vi.fn()
          }
        ]
      })
      fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

      await waitFor(() => {
        expect(showNativePopupMenuMock).toHaveBeenCalledWith(
          expect.objectContaining({
            items: expect.arrayContaining([
              expect.objectContaining({
                type: 'custom',
                id: 'topic:rename',
                shortcutLabel: undefined,
                accelerator: undefined
              })
            ])
          }),
          expect.any(Object)
        )
      })
    } finally {
      delete preferenceValues['topic.create']
    }
  })

  it('renders and selects menu actions in cherry mode', async () => {
    const onSelect = vi.fn()
    preferenceValues['menu.presentation_mode'] = 'cherry'

    renderMenu({ contributions: [{ type: 'command', id: 'tool:web-search', label: 'Web Search', run: onSelect }] })

    fireEvent.contextMenu(screen.getByText('trigger'))
    expect(screen.getByText('Web Search')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Web Search/ }))

    await waitFor(() => expect(onSelect).toHaveBeenCalledOnce())
  })

  it('runs selected cherry menu actions after closing even if the menu unmounts', () => {
    const onOpenChange = vi.fn()
    const onSelect = vi.fn()
    const deferredActions: FrameRequestCallback[] = []
    const requestFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      deferredActions.push(callback)
      return deferredActions.length
    })
    preferenceValues['menu.presentation_mode'] = 'cherry'

    const { unmount } = renderMenu({
      onOpenChange,
      contributions: [{ type: 'command', id: 'tool:web-search', label: 'Web Search', run: onSelect }]
    })

    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))
    fireEvent.click(screen.getByRole('button', { name: /Web Search/ }))

    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    expect(requestFrameSpy).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))
    fireEvent.click(screen.getByRole('button', { name: /Web Search/ }))
    unmount()

    deferredActions[0]?.(0)
    deferredActions[1]?.(0)
    expect(onSelect).toHaveBeenCalledTimes(2)
    requestFrameSpy.mockRestore()
  })

  it('stops cherry context-menu events after an inner menu handles them', () => {
    const outerOpenChange = vi.fn()
    const innerOpenChange = vi.fn()
    preferenceValues['menu.presentation_mode'] = 'cherry'

    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <CommandContextMenu
            location="resource.context"
            onOpenChange={outerOpenChange}
            contributions={[{ type: 'command', id: 'outer:action', label: 'Outer Action', run: vi.fn() }]}>
            <div>
              <CommandContextMenu
                location="resource.context"
                onOpenChange={innerOpenChange}
                contributions={[{ type: 'command', id: 'inner:action', label: 'Inner Action', run: vi.fn() }]}>
                <button type="button">inner trigger</button>
              </CommandContextMenu>
            </div>
          </CommandContextMenu>
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    fireEvent.contextMenu(screen.getByRole('button', { name: 'inner trigger' }))

    expect(innerOpenChange).toHaveBeenCalledWith(true)
    expect(outerOpenChange).not.toHaveBeenCalled()
  })

  it('stops pointer and mouse down events from bubbling out of cherry context menu content', () => {
    const onPointerDown = vi.fn()
    const onMouseDown = vi.fn()
    preferenceValues['menu.presentation_mode'] = 'cherry'

    render(
      <div onPointerDown={onPointerDown} onMouseDown={onMouseDown}>
        <CommandContextKeyProvider>
          <CommandProvider>
            <RegisteredTopicCreate onExecute={vi.fn()} />
            <CommandContextMenu
              location="resource.context"
              contributions={[{ type: 'command', id: 'tool:web-search', label: 'Web Search', run: vi.fn() }]}>
              <button type="button">trigger</button>
            </CommandContextMenu>
          </CommandProvider>
        </CommandContextKeyProvider>
      </div>
    )

    fireEvent.contextMenu(screen.getByText('trigger'))
    const menuContent = screen.getByTestId('menu-content')
    fireEvent.pointerDown(menuContent)
    fireEvent.mouseDown(menuContent)

    expect(onPointerDown).not.toHaveBeenCalled()
    expect(onMouseDown).not.toHaveBeenCalled()
  })

  it('renders action shortcutCommand in cherry mode', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'

    renderMenu({
      contributions: [
        {
          type: 'command',
          id: 'topic:rename',
          label: 'Rename Topic',
          shortcutCommand: 'topic.create',
          run: vi.fn()
        }
      ]
    })

    fireEvent.contextMenu(screen.getByText('trigger'))
    expect(screen.getByRole('button', { name: /Rename Topic/ })).toHaveTextContent('⌘N')
  })

  it('uses async menu actions for native menus', async () => {
    const onSelect = vi.fn()
    showNativePopupMenuMock.mockResolvedValueOnce({ type: 'custom', id: 'tool:async' })

    renderMenu({
      location: 'resource.context',
      resolveContributions: async () => [{ type: 'command', id: 'tool:async', label: 'Async Tool', run: onSelect }]
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    await waitFor(() => {
      expect(showNativePopupMenuMock).toHaveBeenCalledWith(
        expect.objectContaining({
          location: 'resource.context',
          items: [expect.objectContaining({ type: 'custom', id: 'tool:async' })]
        }),
        expect.any(Object)
      )
      expect(onSelect).toHaveBeenCalledOnce()
    })
  })

  it('ignores stale async native menu actions', async () => {
    const firstSelect = vi.fn()
    const secondSelect = vi.fn()
    let resolveFirst: (items: readonly MenuAction[]) => void = () => {}
    showNativePopupMenuMock.mockResolvedValue({ type: 'custom', id: 'tool:second' })
    const resolveContributions = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<readonly MenuAction[]>((resolve) => {
          resolveFirst = resolve
        })
      )
      .mockResolvedValueOnce([{ type: 'command', id: 'tool:second', label: 'Second Tool', run: secondSelect }])

    renderMenu({ location: 'resource.context', resolveContributions })
    const trigger = screen.getByRole('button', { name: 'trigger' })
    fireEvent.contextMenu(trigger)
    fireEvent.contextMenu(trigger)

    await waitFor(() => {
      expect(showNativePopupMenuMock).toHaveBeenCalledTimes(1)
      expect(secondSelect).toHaveBeenCalledOnce()
    })

    resolveFirst([{ type: 'command', id: 'tool:first', label: 'First Tool', run: firstSelect }])
    await Promise.resolve()
    await Promise.resolve()

    expect(showNativePopupMenuMock).toHaveBeenCalledTimes(1)
    expect(firstSelect).not.toHaveBeenCalled()
  })

  it('keeps lazy cherry menus mounted without rendering empty content when static items are empty', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const resolveContributions = vi.fn().mockResolvedValue([])

    renderMenu({ location: 'chat.message.context', resolveContributions })
    await act(async () => {
      fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))
      await Promise.resolve()
    })

    expect(resolveContributions).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('menu-content')).not.toBeInTheDocument()
  })

  it('renders cherry menu content when a lazy resolver returns menu actions', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'

    renderMenu({
      location: 'chat.message.context',
      resolveContributions: () => [{ type: 'command', id: 'tool:fresh', label: 'Fresh Tool', run: vi.fn() }]
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    expect(await screen.findByText('Fresh Tool')).toBeInTheDocument()
    expect(screen.getByTestId('menu-content')).toBeInTheDocument()
  })

  it('renders async menu actions in cherry mode', async () => {
    const onSelect = vi.fn()
    preferenceValues['menu.presentation_mode'] = 'cherry'

    renderMenu({
      location: 'resource.context',
      pendingContributions: [
        { type: 'command', id: 'tool:pending', label: 'Loading Tool', enabled: false, run: onSelect }
      ],
      resolveContributions: async () => [{ type: 'command', id: 'tool:async', label: 'Async Tool', run: onSelect }]
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    expect(screen.getByText('Loading Tool')).toBeInTheDocument()
    expect(await screen.findByText('Async Tool')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Async Tool/ }))

    await waitFor(() => expect(onSelect).toHaveBeenCalledOnce())
  })

  it('uses menu actions as pending lazy cherry items by default', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    let resolveItems: (items: readonly MenuAction[]) => void = () => {}

    renderMenu({
      location: 'resource.context',
      contributions: [{ type: 'command', id: 'tool:current', label: 'Current Tool', enabled: false, run: vi.fn() }],
      resolveContributions: () =>
        new Promise<readonly MenuAction[]>((resolve) => {
          resolveItems = resolve
        })
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    expect(screen.getByText('Current Tool')).toBeInTheDocument()

    act(() => {
      resolveItems([{ type: 'command', id: 'tool:fresh', label: 'Fresh Tool', run: vi.fn() }])
    })

    expect(await screen.findByText('Fresh Tool')).toBeInTheDocument()
  })

  it('falls back to empty menu actions when async resolver fails', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'

    renderMenu({
      location: 'resource.context',
      resolveContributions: async () => {
        throw new Error('probe failed')
      }
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger' }))

    await waitFor(() => {
      expect(loggerWarnMock).toHaveBeenCalledWith('Failed to load menu actions', expect.any(Error))
    })
  })

  it('triggers onOpenChange(true) when clicked in native mode, and onOpenChange(false) when closed', async () => {
    const onOpenChange = vi.fn()
    showNativePopupMenuMock.mockResolvedValueOnce(null)

    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <CommandPopupMenu
            location="resource.context"
            onOpenChange={onOpenChange}
            contributions={[{ type: 'command', id: 'tool:branch', label: 'Branch', run: vi.fn() }]}>
            <button type="button">trigger-popup</button>
          </CommandPopupMenu>
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'trigger-popup' }))

    expect(onOpenChange).toHaveBeenCalledWith(true)

    await waitFor(() => {
      expect(showNativePopupMenuMock).toHaveBeenCalled()
      expect(onOpenChange).toHaveBeenLastCalledWith(false)
    })
  })

  it('runs an immediate popup item synchronously without scheduling a frame', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const onSelect = vi.fn()
    const onOpenChange = vi.fn()
    const frame = vi.spyOn(window, 'requestAnimationFrame')
    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <CommandPopupMenu
            location="resource.context"
            onOpenChange={onOpenChange}
            deferActionsUntilClosed
            contributions={[
              { type: 'command', id: 'instant', label: 'Instant', executeImmediately: true, run: onSelect }
            ]}>
            <button type="button">trigger-popup</button>
          </CommandPopupMenu>
        </CommandProvider>
      </CommandContextKeyProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'trigger-popup' }))
    frame.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Instant' }))
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect.mock.invocationCallOrder[0]).toBeLessThan(onOpenChange.mock.invocationCallOrder.at(-1)!)
    expect(frame).not.toHaveBeenCalled()
    const close = screen.getByTestId('dropdown-menu-close-complete')
    expect(fireEvent.click(close)).toBe(false)
    expect(fireEvent.click(close)).toBe(true)
    expect(frame).not.toHaveBeenCalled()
    frame.mockRestore()
  })

  it('runs deferred cherry popup actions after the close lifecycle finishes', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const onOpenChange = vi.fn()
    const onSelect = vi.fn()
    let frameCallback: FrameRequestCallback | undefined
    const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frameCallback = callback
      return 1
    })

    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <CommandPopupMenu
            location="resource.context"
            onOpenChange={onOpenChange}
            deferActionsUntilClosed
            contributions={[{ type: 'command', id: 'tool:branch', label: 'Branch', run: onSelect }]}>
            <button type="button">trigger-popup</button>
          </CommandPopupMenu>
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'trigger-popup' }))
    expect(onOpenChange).toHaveBeenNthCalledWith(1, true)

    fireEvent.click(screen.getByRole('button', { name: /Branch/ }))
    expect(onOpenChange).toHaveBeenNthCalledWith(2, false)
    expect(onSelect).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('dropdown-menu-close-complete'))
    expect(onSelect).not.toHaveBeenCalled()

    act(() => frameCallback?.(0))
    expect(onSelect).toHaveBeenCalledOnce()

    requestAnimationFrameSpy.mockRestore()
  })

  it('keeps disabled popup extra item descriptions in a tooltip in cherry mode', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const onSelect = vi.fn()

    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <CommandPopupMenu
            location="resource.context"
            contributions={[
              {
                type: 'command',
                id: 'tool:branch',
                label: 'New Branch',
                description: 'You are already at the end of this branch.',
                enabled: false,
                run: onSelect
              }
            ]}>
            <button type="button">trigger-popup</button>
          </CommandPopupMenu>
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'trigger-popup' }))

    expect(screen.getByText('New Branch')).toBeInTheDocument()
    expect(screen.queryByText('You are already at the end of this branch.')).not.toBeInTheDocument()
    expect(screen.getByTestId('mock-tooltip')).toHaveAttribute(
      'data-content',
      'You are already at the end of this branch.'
    )

    fireEvent.click(screen.getByRole('button', { name: /New Branch/ }))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('triggers onOpenChange(true) when right-clicked in cherry mode, and onOpenChange(false) when selecting item', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const onOpenChange = vi.fn()
    const onSelect = vi.fn()

    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <CommandContextMenu
            location="resource.context"
            onOpenChange={onOpenChange}
            contributions={[{ type: 'command', id: 'tool:branch', label: 'Branch', run: onSelect }]}>
            <button type="button">trigger-context</button>
          </CommandContextMenu>
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    fireEvent.contextMenu(screen.getByRole('button', { name: 'trigger-context' }))
    expect(onOpenChange).toHaveBeenNthCalledWith(1, true)

    fireEvent.click(screen.getByRole('button', { name: /Branch/ }))
    expect(onOpenChange).toHaveBeenNthCalledWith(2, false)

    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledOnce()
    })
  })

  it('does not rerender closed cherry menus when shortcutPreferences changes', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    let menuRenders = 0

    function CountedMenuProbe() {
      menuRenders += 1
      return (
        <CommandContextMenu location="resource.context" resolveContributions={() => []}>
          <button type="button">probe-trigger</button>
        </CommandContextMenu>
      )
    }

    const MemoizedProbe = (require('react') as typeof ReactType).memo(CountedMenuProbe)
    const originalShortcutPrefs = preferenceValues['shortcut.new_topic']

    const { rerender } = render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <MemoizedProbe />
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    expect(menuRenders).toBe(1)

    preferenceValues['shortcut.new_topic'] = { enabled: true, shortcut: ['CommandOrControl', 'Shift', 'N'] }
    rerender(
      <CommandContextKeyProvider>
        <CommandProvider>
          <MemoizedProbe />
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    expect(menuRenders).toBe(1)
    preferenceValues['shortcut.new_topic'] = originalShortcutPrefs
  })

  it.each(['context', 'popup'])(
    'cancels the previous selection if a %s menu reopens before focus cleanup',
    async (kind) => {
      preferenceValues['menu.presentation_mode'] = 'cherry'
      const run = vi.fn()
      const dispose = commandService.registerView('reopened', run, ['topic.rename'])
      const props = {
        location: 'topic.context' as const,
        target: { viewId: 'reopened' },
        contributions: [{ type: 'command' as const, command: 'topic.rename', label: 'Rename' }],
        children: <button type="button">Trigger</button>
      }
      try {
        render(
          <MenuProviders>
            {kind === 'context' ? (
              <CommandContextMenu {...props} />
            ) : (
              <CommandPopupMenu {...props} deferActionsUntilClosed />
            )}
          </MenuProviders>
        )
        const open = () =>
          kind === 'context'
            ? fireEvent.contextMenu(screen.getByText('Trigger'))
            : fireEvent.click(screen.getByText('Trigger'))
        open()
        fireEvent.click(screen.getByText('Rename'))
        open()
        fireEvent.click(screen.getByTestId('cancel-open-menu'))
        if (kind === 'context') {
          const content = screen.getByTestId('menu-content')
          act(() => {
            content.dispatchEvent(new CustomEvent('focusScope.autoFocusOnUnmount'))
          })
        } else fireEvent.click(screen.getByTestId('dropdown-menu-close-complete'))
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
        expect(run).not.toHaveBeenCalled()
      } finally {
        dispose()
      }
    }
  )

  it('keeps lazy popup menu content mounted through close so deferred and immediate close handlers run', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const onDeferred = vi.fn()
    const onImmediate = vi.fn()
    const onOpenChange = vi.fn()
    let frameCallback: FrameRequestCallback | undefined
    const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frameCallback = callback
      return 1
    })

    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <CommandPopupMenu
            location="resource.context"
            onOpenChange={onOpenChange}
            deferActionsUntilClosed
            resolveContributions={() => [
              { type: 'command', id: 'deferred', label: 'Deferred Export', run: onDeferred },
              {
                type: 'submenu',
                id: 'actions',
                label: 'Actions',
                children: [
                  {
                    type: 'command',
                    id: 'instant',
                    label: 'Instant Action',
                    executeImmediately: true,
                    run: onImmediate
                  }
                ]
              }
            ]}>
            <button type="button">lazy-popup-trigger</button>
          </CommandPopupMenu>
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    expect(screen.queryByTestId('dropdown-menu-content')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'lazy-popup-trigger' }))
    expect(screen.getByTestId('dropdown-menu-root')).toHaveAttribute('data-state', 'open')
    fireEvent.click(screen.getByRole('button', { name: 'Deferred Export' }))

    expect(screen.getByTestId('dropdown-menu-root')).toHaveAttribute('data-state', 'closed')
    expect(screen.getByTestId('dropdown-menu-content')).toBeInTheDocument()
    expect(onDeferred).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('dropdown-menu-close-complete'))
    expect(screen.queryByTestId('dropdown-menu-content')).not.toBeInTheDocument()
    act(() => frameCallback?.(0))
    expect(onDeferred).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: 'lazy-popup-trigger' }))
    fireEvent.click(screen.getByRole('button', { name: 'Instant Action' }))
    expect(onImmediate).toHaveBeenCalledOnce()
    const close = screen.getByTestId('dropdown-menu-close-complete')
    expect(fireEvent.click(close)).toBe(false)

    requestAnimationFrameSpy.mockRestore()
  })

  it('does not strand context or popup menus open when resolveContributions returns only separators or empty items', () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    const onContextOpenChange = vi.fn()
    const onPopupOpenChange = vi.fn()

    render(
      <CommandContextKeyProvider>
        <CommandProvider>
          <CommandContextMenu
            location="resource.context"
            onOpenChange={onContextOpenChange}
            resolveContributions={() => [{ type: 'separator' }]}>
            <button type="button">empty-context-trigger</button>
          </CommandContextMenu>
          <CommandPopupMenu
            location="resource.context"
            onOpenChange={onPopupOpenChange}
            resolveContributions={() => [{ type: 'separator' }]}>
            <button type="button">empty-popup-trigger</button>
          </CommandPopupMenu>
        </CommandProvider>
      </CommandContextKeyProvider>
    )

    const contextTrigger = screen.getByRole('button', { name: 'empty-context-trigger' })
    const popupTrigger = screen.getByRole('button', { name: 'empty-popup-trigger' })

    fireEvent.contextMenu(contextTrigger)
    expect(onContextOpenChange).not.toHaveBeenCalled()
    expect(screen.getByTestId('context-menu-root')).toHaveAttribute('data-state', 'closed')
    expect(screen.queryByTestId('menu-content')).not.toBeInTheDocument()

    fireEvent.click(popupTrigger)
    expect(onPopupOpenChange).not.toHaveBeenCalled()
    expect(screen.getByTestId('dropdown-menu-root')).toHaveAttribute('data-state', 'closed')
    expect(popupTrigger).toBeInTheDocument()
  })

  it('ignores retained closing popup and context items including submenu and checkbox entries', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    loggerErrorMock.mockClear()
    const onCommand = vi.fn()
    const onSubCommand = vi.fn()
    const onToggle = vi.fn()

    function DynamicMenuHarness() {
      const [popupOpen, setPopupOpen] = useState(false)
      const [contextOpen, setContextOpen] = useState(false)
      const makeItems = (open: boolean): MenuAction[] =>
        open
          ? [
              { type: 'command', id: 'dyn:open', label: 'Open Item', run: onCommand },
              { type: 'command', id: 'dyn:toggle', label: 'Pin Item', checked: false, run: onToggle },
              {
                type: 'submenu',
                id: 'dyn:more',
                label: 'More',
                children: [{ type: 'command', id: 'dyn:sub', label: 'Sub Action', run: onSubCommand }]
              }
            ]
          : []

      return (
        <CommandContextKeyProvider>
          <CommandProvider>
            <CommandPopupMenu
              location="resource.context"
              contributions={makeItems(popupOpen)}
              onOpenChange={setPopupOpen}
              deferActionsUntilClosed>
              <button type="button">dyn-popup-trigger</button>
            </CommandPopupMenu>
            <CommandContextMenu
              location="resource.context"
              contributions={makeItems(contextOpen)}
              onOpenChange={setContextOpen}>
              <button type="button">dyn-context-trigger</button>
            </CommandContextMenu>
          </CommandProvider>
        </CommandContextKeyProvider>
      )
    }

    render(<DynamicMenuHarness />)

    // Dismissed popup keeps closingItems mounted while contributions become empty.
    fireEvent.click(screen.getByRole('button', { name: 'dyn-popup-trigger' }))
    expect(screen.getByTestId('dropdown-menu-root')).toHaveAttribute('data-state', 'open')
    fireEvent.click(screen.getAllByTestId('cancel-open-menu')[0])
    expect(screen.getByTestId('dropdown-menu-root')).toHaveAttribute('data-state', 'closed')

    fireEvent.click(screen.getByRole('button', { name: 'Open Item' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin Item' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sub Action' }))
    await Promise.resolve()

    expect(onCommand).not.toHaveBeenCalled()
    expect(onToggle).not.toHaveBeenCalled()
    expect(onSubCommand).not.toHaveBeenCalled()
    expect(loggerErrorMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('dropdown-menu-close-complete'))

    // Dismissed context menu keeps closingItems mounted while contributions become empty.
    fireEvent.contextMenu(screen.getByRole('button', { name: 'dyn-context-trigger' }))
    expect(screen.getByTestId('context-menu-root')).toHaveAttribute('data-state', 'open')
    fireEvent.click(screen.getAllByTestId('cancel-open-menu')[1])
    expect(screen.getByTestId('context-menu-root')).toHaveAttribute('data-state', 'closed')

    fireEvent.click(screen.getByRole('button', { name: 'Open Item' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin Item' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sub Action' }))
    await Promise.resolve()

    expect(onCommand).not.toHaveBeenCalled()
    expect(onToggle).not.toHaveBeenCalled()
    expect(onSubCommand).not.toHaveBeenCalled()
    expect(loggerErrorMock).not.toHaveBeenCalled()
  })

  it('prevents synchronous double-selection on the same popup item before React rerenders', async () => {
    preferenceValues['menu.presentation_mode'] = 'cherry'
    loggerErrorMock.mockClear()
    const onRun = vi.fn()
    const deferredActions: FrameRequestCallback[] = []
    const requestFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      deferredActions.push(callback)
      return deferredActions.length
    })

    try {
      render(
        <CommandContextKeyProvider>
          <CommandProvider>
            <CommandPopupMenu
              location="resource.context"
              contributions={[{ type: 'command', id: 'dyn:once', label: 'Run Once', run: onRun }]}>
              <button type="button">once-popup-trigger</button>
            </CommandPopupMenu>
          </CommandProvider>
        </CommandContextKeyProvider>
      )

      fireEvent.click(screen.getByRole('button', { name: 'once-popup-trigger' }))
      const item = screen.getByRole('button', { name: 'Run Once' })
      fireEvent.click(item)
      fireEvent.click(item)
      await Promise.resolve()

      for (const cb of deferredActions) cb(0)
      expect(onRun).toHaveBeenCalledTimes(1)
      expect(loggerErrorMock).not.toHaveBeenCalled()
    } finally {
      requestFrameSpy.mockRestore()
    }
  })
})
