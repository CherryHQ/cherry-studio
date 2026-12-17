// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  cloneElement,
  createContext,
  isValidElement,
  use
} from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GitBranchStatusPill } from '../GitBranchStatusPill'

const mockGetCurrentBranch = vi.fn()
const mockListRefs = vi.fn()
const mockNotify = vi.fn()
const mockRpcClient = {
  worktree: {
    getCurrentBranch: (...args: unknown[]) => mockGetCurrentBranch(...args),
    listRefs: (...args: unknown[]) => mockListRefs(...args)
  },
  branch: {
    inspectSwitch: vi.fn(),
    switch: vi.fn()
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', () => {
  type PopoverCtx = { open: boolean; onOpenChange: (next: boolean) => void }
  const PopoverContext = createContext<PopoverCtx>({ open: false, onOpenChange: () => {} })

  const Popover = ({
    children,
    open = false,
    onOpenChange = () => {}
  }: {
    children?: ReactNode
    open?: boolean
    onOpenChange?: (next: boolean) => void
  }) => <PopoverContext value={{ open, onOpenChange }}>{children}</PopoverContext>

  const PopoverTrigger = ({ children, asChild }: { children: ReactNode; asChild?: boolean }) => {
    const { open, onOpenChange } = use(PopoverContext)
    const toggle = () => onOpenChange(!open)
    if (asChild && isValidElement(children)) {
      const child = children as ReactElement<{ onClick?: (event: MouseEvent) => void }>
      // eslint-disable-next-line @eslint-react/no-clone-element -- mock reproduces Radix asChild slot behavior
      return cloneElement(child, {
        onClick: (event: MouseEvent) => {
          child.props.onClick?.(event)
          toggle()
        }
      })
    }
    return (
      <button type="button" onClick={toggle}>
        {children}
      </button>
    )
  }

  const PopoverContent = ({ children }: { children?: ReactNode }) => {
    const { open } = use(PopoverContext)
    return open ? <div data-testid="popover-content">{children}</div> : null
  }

  const Button = ({
    children,
    type = 'button',
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => (
    <button type={type} {...props}>
      {children}
    </button>
  )

  const Input = (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />
  const ScrollArea = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  )
  const Dialog = ({ children, open }: { children?: ReactNode; open?: boolean }) => (open ? <div>{children}</div> : null)
  const DialogContent = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DialogDescription = ({ children }: { children?: ReactNode }) => <p>{children}</p>
  const DialogFooter = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DialogHeader = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DialogTitle = ({ children }: { children?: ReactNode }) => <h2>{children}</h2>

  return {
    Button,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Input,
    Popover,
    PopoverContent,
    PopoverTrigger,
    ScrollArea
  }
})

describe('GitBranchStatusPill', () => {
  beforeEach(() => {
    mockGetCurrentBranch.mockReset()
    mockListRefs.mockReset()
    mockNotify.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it('fetches getCurrentBranch once on mount, preserves loaded pill if listRefs fails, and refreshes via listRefs on open', async () => {
    mockGetCurrentBranch.mockResolvedValue({ branch: 'main' })
    mockListRefs.mockRejectedValueOnce(new Error('transient listRefs failure')).mockResolvedValueOnce({
      items: [
        {
          ref: 'refs/heads/feature/refreshed',
          name: 'feature/refreshed',
          kind: 'local',
          isCurrent: true,
          isDefault: false,
          isWorktree: false
        }
      ],
      totalCount: 1,
      currentBranch: 'feature/refreshed'
    })

    render(<GitBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    await act(async () => {})

    // Only GitBranchStatusPill issues the initial getCurrentBranch RPC; child popover skips duplicate fetch.
    expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1)
    const trigger = screen.getByTestId('git-branch-switcher-trigger')
    expect(trigger.textContent).toBe('main')

    // Opening the popover refreshes refs via listRefs; a transient failure must not clear the pill.
    fireEvent.click(trigger)
    await act(async () => {})
    expect(mockListRefs).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('git-branch-switcher-trigger').textContent).toBe('main')

    // Close and reopen: successful listRefs refreshes currentBranch.
    fireEvent.click(screen.getByTestId('git-branch-switcher-trigger'))
    fireEvent.click(screen.getByTestId('git-branch-switcher-trigger'))
    await act(async () => {})
    expect(mockListRefs).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('git-branch-switcher-trigger').textContent).toBe('feature/refreshed')
  })
})
