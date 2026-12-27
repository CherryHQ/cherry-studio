import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Activity, useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@cherrystudio/ui'
import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'
import { OPEN_MAIN_ROUTE_EVENT } from '@renderer/services/mainWindowNavigation'
import type { ResourceEditDialogTarget } from '@renderer/types/resourceCatalog'

import { ResourceEditDialogHost } from '../ResourceEditDialogHost'

const mocks = vi.hoisted(() => ({
  onOpenChange: vi.fn(),
  useAgent: vi.fn(),
  useAssistantApiById: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn(),
      warn: vi.fn()
    })
  }
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistantApiById: mocks.useAssistantApiById
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: mocks.useAgent
}))

vi.mock('@renderer/hooks/agent/useAgentModelFilter', () => ({
  useAgentModelFilter: () => vi.fn(() => true)
}))

vi.unmock('@cherrystudio/ui')

vi.mock('../AssistantEditDialog', async () => {
  const { Dialog, DialogContent, DialogTitle } = await import('@cherrystudio/ui')
  return {
    AssistantEditDialog: ({
      open,
      onOpenChange,
      onCloseForNavigation,
      resource
    }: {
      open: boolean
      onOpenChange: (open: boolean) => void
      onCloseForNavigation?: () => void
      resource: { id: string } | null
    }) =>
      resource ? (
        <div data-testid="assistant-edit-dialog" data-open={open}>
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
              <DialogTitle>Edit assistant</DialogTitle>
              <button type="button" onClick={() => onOpenChange(false)}>
                close
              </button>
              <button type="button" onClick={() => onCloseForNavigation?.()}>
                close for navigation
              </button>
            </DialogContent>
          </Dialog>
        </div>
      ) : null
  }
})

vi.mock('../AgentEditDialog', async () => {
  const { Dialog, DialogContent, DialogTitle } = await import('@cherrystudio/ui')
  return {
    AgentEditDialog: ({
      open,
      onOpenChange,
      onCloseForNavigation,
      resource
    }: {
      open: boolean
      onOpenChange: (open: boolean) => void
      onCloseForNavigation?: () => void
      resource: { id: string } | null
    }) =>
      resource ? (
        <div data-testid="agent-edit-dialog" data-open={open}>
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
              <DialogTitle>Edit agent</DialogTitle>
              <button type="button" onClick={() => onOpenChange(false)}>
                close
              </button>
              <button type="button" onClick={() => onCloseForNavigation?.()}>
                close for navigation
              </button>
            </DialogContent>
          </Dialog>
        </div>
      ) : null
  }
})

describe('ResourceEditDialogHost', () => {
  it('consumes a local agent edit request before hiding the workspace so Back stays in the workspace', () => {
    vi.useFakeTimers()
    mocks.useAgent.mockReturnValue({ agent: { id: 'local-1', type: 'local' } })

    function Workspace() {
      const [settings, setSettings] = useState(false)
      const [target, setTarget] = useState<ResourceEditDialogTarget | null>(null)
      useEffect(() => {
        const navigate = (event: Event) => {
          event.preventDefault()
          setSettings(true)
        }
        window.addEventListener(OPEN_MAIN_ROUTE_EVENT, navigate)
        return () => window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, navigate)
      }, [])
      return (
        <>
          {settings && (
            <button type="button" onClick={() => setSettings(false)}>
              Back to workspace
            </button>
          )}
          <Activity mode={settings ? 'hidden' : 'visible'}>
            <button type="button" onClick={() => setTarget({ kind: 'agent', id: 'local-1' })}>
              Edit local agent
            </button>
            <span>{target ? 'Pending edit' : 'No pending edit'}</span>
            <ResourceEditDialogHost target={target} onOpenChange={(open) => !open && setTarget(null)} />
          </Activity>
        </>
      )
    }

    render(<Workspace />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit local agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to workspace' }))

    expect(screen.queryByRole('button', { name: 'Back to workspace' })).not.toBeInTheDocument()
    expect(screen.getByText('No pending edit')).toBeVisible()
    expect(screen.queryByTestId('agent-edit-dialog')).not.toBeInTheDocument()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    mocks.onOpenChange.mockReset()
    mocks.useAssistantApiById.mockReset()
    mocks.useAssistantApiById.mockReturnValue({
      assistant: { id: 'assistant-1' },
      error: undefined
    })
    mocks.useAgent.mockReset()
    mocks.useAgent.mockReturnValue({
      agent: { id: 'agent-1' },
      error: undefined
    })
  })

  it('loads an assistant edit target by key', () => {
    render(
      <ResourceEditDialogHost target={{ kind: 'assistant', id: 'assistant-1' }} onOpenChange={mocks.onOpenChange} />
    )

    expect(mocks.useAssistantApiById).toHaveBeenCalledWith('assistant-1')
    expect(screen.getByTestId('assistant-edit-dialog')).toHaveAttribute('data-open', 'true')
  })

  it('loads an agent edit target by key', () => {
    render(<ResourceEditDialogHost target={{ kind: 'agent', id: 'agent-1' }} onOpenChange={mocks.onOpenChange} />)

    expect(mocks.useAgent).toHaveBeenCalledWith('agent-1')
    expect(screen.getByTestId('agent-edit-dialog')).toHaveAttribute('data-open', 'true')
  })

  it('keeps the target mounted until the shared unmount delay expires', async () => {
    vi.useFakeTimers()

    render(<ResourceEditDialogHost target={{ kind: 'agent', id: 'agent-1' }} onOpenChange={mocks.onOpenChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'close' }))

    expect(screen.getByTestId('agent-edit-dialog')).toHaveAttribute('data-open', 'false')
    expect(mocks.onOpenChange).not.toHaveBeenCalled()

    await act(() => vi.advanceTimersByTime(DIALOG_UNMOUNT_DELAY_MS - 1))
    expect(mocks.onOpenChange).not.toHaveBeenCalled()

    await act(() => vi.advanceTimersByTime(1))
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)
  })

  it('reopens the same logical target and cancels its pending close', async () => {
    vi.useFakeTimers()

    const { rerender } = render(
      <ResourceEditDialogHost target={{ kind: 'agent', id: 'agent-1' }} onOpenChange={mocks.onOpenChange} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'close' }))
    expect(screen.getByTestId('agent-edit-dialog')).toHaveAttribute('data-open', 'false')

    await act(() => vi.advanceTimersByTime(DIALOG_UNMOUNT_DELAY_MS - 1))
    rerender(<ResourceEditDialogHost target={{ kind: 'agent', id: 'agent-1' }} onOpenChange={mocks.onOpenChange} />)

    expect(screen.getByTestId('agent-edit-dialog')).toHaveAttribute('data-open', 'true')

    await act(() => vi.advanceTimersByTime(DIALOG_UNMOUNT_DELAY_MS))
    expect(mocks.onOpenChange).not.toHaveBeenCalled()
  })

  it('clears the target immediately when closing for navigation', () => {
    render(<ResourceEditDialogHost target={{ kind: 'agent', id: 'agent-1' }} onOpenChange={mocks.onOpenChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'close for navigation' }))

    expect(mocks.onOpenChange).toHaveBeenCalledTimes(1)
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)
    expect(screen.getByTestId('agent-edit-dialog')).toHaveAttribute('data-open', 'false')
  })

  it('flushes a pending close when the host is hidden before the unmount delay expires', () => {
    vi.useFakeTimers()

    function Workspace() {
      const [settings, setSettings] = useState(false)
      const [target, setTarget] = useState<ResourceEditDialogTarget | null>(null)
      return (
        <>
          {settings ? (
            <button type="button" onClick={() => setSettings(false)}>
              Back to workspace
            </button>
          ) : null}
          <Activity mode={settings ? 'hidden' : 'visible'}>
            <button type="button" onClick={() => setTarget({ kind: 'agent', id: 'agent-1' })}>
              Edit agent
            </button>
            <span>{target ? 'Pending edit' : 'No pending edit'}</span>
            <ResourceEditDialogHost target={target} onOpenChange={(open) => !open && setTarget(null)} />
          </Activity>
          <button type="button" onClick={() => setSettings(true)}>
            Open settings
          </button>
        </>
      )
    }

    render(<Workspace />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'close' }))
    expect(screen.getByText('Pending edit')).toBeVisible()

    // Hiding the retained workspace cancels the delayed-clear timer; the
    // pending close must flush instead of reopening the editor on return.
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }))
    expect(screen.getByText('No pending edit')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Back to workspace' }))
    expect(screen.getByText('No pending edit')).toBeVisible()
    expect(screen.queryByTestId('agent-edit-dialog')).not.toBeInTheDocument()
  })

  it('returns focus to the opener when closing leaves focus on <body>', async () => {
    vi.useFakeTimers()
    try {
      function Workspace() {
        const [target, setTarget] = useState<ResourceEditDialogTarget | null>(null)
        return (
          <>
            <button type="button" onClick={() => setTarget({ kind: 'assistant', id: 'assistant-1' })}>
              Edit assistant
            </button>
            {/* Conditional mount, as in Topics: the host appears only once a target is set. */}
            {target ? (
              <ResourceEditDialogHost target={target} onOpenChange={(open) => !open && setTarget(null)} />
            ) : null}
          </>
        )
      }

      render(<Workspace />)
      const opener = screen.getByRole('button', { name: 'Edit assistant' })
      opener.focus()
      expect(opener).toHaveFocus()

      fireEvent.click(opener)
      expect(screen.getByTestId('assistant-edit-dialog')).toHaveAttribute('data-open', 'true')

      // Focus is on the dialog's own close control while it is mounted, as in
      // production (no manual blur: the real dialog unmounts out from under it).
      const close = screen.getByRole('button', { name: 'close' })
      close.focus()
      fireEvent.click(close)
      expect(screen.getByTestId('assistant-edit-dialog')).toHaveAttribute('data-open', 'false')

      // The close delay fires first: the target unmounts and focus drops to
      // <body>. The restore timer has not fired yet, so focus must be untouched.
      act(() => {
        vi.advanceTimersByTime(DIALOG_UNMOUNT_DELAY_MS)
      })
      expect(screen.queryByTestId('assistant-edit-dialog')).not.toBeInTheDocument()
      expect(document.activeElement).toBe(document.body)
      expect(opener).not.toHaveFocus()

      // Only once the unmount has landed does the host hand focus back.
      act(() => {
        vi.advanceTimersByTime(50)
      })
      expect(opener).toHaveFocus()
      expect(document.activeElement).not.toBe(document.body)
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns focus to the pre-menu trigger when opened from a real dropdown menu (conditional host)', async () => {
    try {
      function Workspace() {
        const [target, setTarget] = useState<ResourceEditDialogTarget | null>(null)
        const [menuOpen, setMenuOpen] = useState(false)
        return (
          <>
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button type="button">More</button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem
                  onSelect={() => {
                    // Production (CommandPopupMenu) dispatches Edit while the
                    // menu is still exiting — immediately, or one frame after
                    // close starts — so a conditional host mounts with the menu
                    // content still in the DOM and the item focused. jsdom
                    // Presence unmounts on close (no exit animation runs), so
                    // stage that same state with the real Radix DOM: dispatch
                    // first, close on the next tick.
                    setTarget({ kind: 'assistant', id: 'assistant-1' })
                    window.setTimeout(() => setMenuOpen(false), 0)
                  }}>
                  Edit assistant
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {/* Conditional mount, as in Topics: no host (hence no focus listener
                exists before the edit target is set. */}
            {target ? (
              <ResourceEditDialogHost target={target} onOpenChange={(open) => !open && setTarget(null)} />
            ) : null}
          </>
        )
      }

      render(<Workspace />)
      const trigger = screen.getByRole('button', { name: 'More' })
      trigger.focus()
      expect(trigger).toHaveFocus()
      expect(screen.queryByTestId('assistant-edit-dialog')).not.toBeInTheDocument()

      fireEvent.keyDown(trigger, { key: 'Enter' })
      const item = await screen.findByRole('menuitem', { name: 'Edit assistant' })

      // The contract the host's menu-trigger recovery relies on, asserted
      // against the real Radix DOM (not a hand-built stand-in): Radix labels
      // the content with its trigger's id.
      expect(trigger.id).not.toBe('')
      expect(item.closest('[data-slot="dropdown-menu-content"]')).toHaveAttribute('aria-labelledby', trigger.id)

      item.focus()
      expect(item).toHaveFocus()

      fireEvent.click(item)
      expect(await screen.findByTestId('assistant-edit-dialog')).toHaveAttribute('data-open', 'true')
      // The real Dialog's focus scope has taken focus into the dialog by now;
      // the host captured the trigger before that, in its layout effect.
      await waitFor(() => expect(screen.getByRole('button', { name: 'close' })).toHaveFocus())
      // The staged close lands; the menu content unmounts under the dialog.
      await waitFor(() => expect(screen.queryByRole('menuitem')).not.toBeInTheDocument())

      const close = screen.getByRole('button', { name: 'close' })
      close.focus()
      vi.useFakeTimers()
      fireEvent.click(close)
      expect(screen.getByTestId('assistant-edit-dialog')).toHaveAttribute('data-open', 'false')

      act(() => {
        vi.advanceTimersByTime(DIALOG_UNMOUNT_DELAY_MS)
      })
      expect(screen.queryByTestId('assistant-edit-dialog')).not.toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(50)
      })
      expect(trigger).toHaveFocus()
      expect(document.activeElement).not.toBe(document.body)
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders nothing without a target', () => {
    render(<ResourceEditDialogHost target={null} onOpenChange={mocks.onOpenChange} />)

    expect(screen.queryByTestId('assistant-edit-dialog')).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-edit-dialog')).not.toBeInTheDocument()
  })
})
