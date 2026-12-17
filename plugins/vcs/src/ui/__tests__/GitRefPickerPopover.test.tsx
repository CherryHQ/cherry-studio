// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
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

import type { GitRefItem } from '../../server/rpcContract'
import { GitRefPickerPopover } from '../GitRefPickerPopover'

const mockGetCachedRefs = vi.fn()
const mockListRefs = vi.fn()
const mockRpcClient = {
  worktree: {
    getCachedRefs: (...args: unknown[]) => mockGetCachedRefs(...args),
    listRefs: (...args: unknown[]) => mockListRefs(...args)
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({
    t: (key: string) => key
  })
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

  return { Button, Input, Popover, PopoverContent, PopoverTrigger, ScrollArea }
})

function makeRef(name: string): GitRefItem {
  return {
    ref: `refs/heads/${name}`,
    name,
    kind: 'local',
    isCurrent: name === 'main',
    isDefault: name === 'main',
    isWorktree: false
  }
}

describe('GitRefPickerPopover', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockGetCachedRefs.mockReset().mockResolvedValue(null)
    mockListRefs.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('clears stale server-search rows while a new query is in flight or fails', async () => {
    let rejectBeta!: (reason: Error) => void
    const betaPromise = new Promise<never>((_resolve, reject) => {
      rejectBeta = reject
    })

    mockListRefs.mockImplementation(({ query }: { query?: string }) => {
      if (!query) {
        return Promise.resolve({
          items: [makeRef('main')],
          totalCount: 6000,
          currentBranch: 'main'
        })
      }
      if (query === 'alpha') {
        return Promise.resolve({
          items: [makeRef('alpha')],
          totalCount: 1,
          currentBranch: 'alpha'
        })
      }
      if (query === 'beta') {
        return betaPromise
      }
      return Promise.resolve({ items: [], totalCount: 0, currentBranch: 'main' })
    })

    const onSelect = vi.fn()
    const onBranch = vi.fn()
    render(
      <GitRefPickerPopover
        parentPath="/repo"
        triggerText="Pick ref"
        triggerTestId="ref-picker-trigger"
        onSelect={onSelect}
        onCurrentBranchChange={onBranch}
      />
    )
    await act(async () => {})

    fireEvent.click(screen.getByTestId('ref-picker-trigger'))
    await act(async () => {})

    const searchInput = screen.getByPlaceholderText('worktree.options.search_refs')
    fireEvent.change(searchInput, { target: { value: 'alpha' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })

    expect(screen.getByRole('button', { name: 'alpha' })).toBeTruthy()
    expect(onBranch).toHaveBeenCalledWith('alpha', 'refresh')

    // Typing a new query immediately clears the prior query's results before debounce/network completes.
    fireEvent.change(searchInput, { target: { value: 'beta' } })
    expect(screen.queryByRole('button', { name: 'alpha' })).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(mockListRefs).toHaveBeenCalledWith(
      { parentPath: '/repo', query: 'beta', limit: 5000 },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(screen.queryByRole('button', { name: 'alpha' })).toBeNull()

    await act(async () => {
      rejectBeta(new Error('rpc failed'))
    })
    expect(screen.queryByRole('button', { name: 'alpha' })).toBeNull()
    expect(screen.getByText('worktree.options.no_refs')).toBeTruthy()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('highlights only the exact qualified activeRef even when a local branch name collides with the remote ref', async () => {
    const remoteItem: GitRefItem = {
      ref: 'refs/remotes/origin/release',
      name: 'origin/release',
      kind: 'remote',
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }
    const collidingLocal: GitRefItem = {
      ref: 'refs/heads/refs/remotes/origin/release',
      name: 'refs/remotes/origin/release',
      kind: 'local',
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }

    mockListRefs.mockResolvedValue({
      items: [collidingLocal, remoteItem],
      totalCount: 2,
      currentBranch: 'main'
    })

    render(
      <GitRefPickerPopover
        parentPath="/repo"
        activeRef="refs/remotes/origin/release"
        triggerText="Based on origin/release"
        triggerTestId="ref-picker-trigger"
        onSelect={vi.fn()}
      />
    )
    await act(async () => {})

    fireEvent.click(screen.getByTestId('ref-picker-trigger'))
    await act(async () => {})

    const popover = within(screen.getByTestId('popover-content'))
    const remoteBtn = popover.getByRole('button', { name: /^origin\/release\b/ })
    const localBtn = popover.getByRole('button', { name: 'refs/remotes/origin/release' })
    expect(remoteBtn.className).toContain('bg-accent text-accent-foreground')
    expect(localBtn.className).not.toContain('bg-accent text-accent-foreground')
  })
})
