// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest'

import SiblingNavigator, { __testResetPendingSiblingNavigatorFocus } from '../SiblingNavigator'

vi.unmock('@cherrystudio/ui')

const scrollIntoView = HTMLElement.prototype.scrollIntoView
beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterAll(() => {
  HTMLElement.prototype.scrollIntoView = scrollIntoView
})

// Mirrors production (siblingsMap): every member maps to the same group, and
// the active index tracks the activated branch — not a fixed position.
const navigatorState = vi.hoisted(() => ({ activeBranchId: 'current' }))

const GROUP = [
  { id: 'first', preview: 'First branch' },
  { id: 'current', preview: 'Current branch' },
  { id: 'last', preview: 'Last branch' }
] as const

const setActiveBranch = vi.fn()

vi.mock('../../MessageListProvider', () => ({
  useMessageListActions: () => ({
    setActiveBranch,
    notifyError: vi.fn()
  }),
  useMessageListUi: () => ({
    getMessageSiblings: () => ({
      group: [...GROUP],
      activeIndex: GROUP.findIndex((item) => item.id === navigatorState.activeBranchId)
    })
  })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  navigatorState.activeBranchId = 'current'
  __testResetPendingSiblingNavigatorFocus()
})

function nextButton() {
  return document.querySelector('[data-sibling-nav="next"]') as HTMLButtonElement
}

describe('SiblingNavigator focus return (fix/26145)', () => {
  it('keeps focus on Next after switching branches', async () => {
    setActiveBranch.mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(<SiblingNavigator messageId="current" />)

    const next = nextButton()
    expect(next).toBeInTheDocument()

    next.focus()
    expect(next).toHaveFocus()

    await user.click(next)

    expect(setActiveBranch).toHaveBeenCalledWith('last')
    await waitFor(() => expect(next).toHaveFocus())
  })

  it('keeps focus on Previous after switching branches', async () => {
    setActiveBranch.mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(<SiblingNavigator messageId="current" />)

    const prev = document.querySelector('[data-sibling-nav="prev"]') as HTMLButtonElement
    prev.focus()

    await user.click(prev)

    expect(setActiveBranch).toHaveBeenCalledWith('first')
    await waitFor(() => expect(prev).toHaveFocus())
  })

  it('restores focus to the same control in the remounted branch navigator', async () => {
    setActiveBranch.mockImplementation(() => Promise.resolve(undefined))
    const { unmount } = render(<SiblingNavigator messageId="current" />)

    const next = nextButton()
    next.focus()
    // Sync click + immediate unmount simulates the pane revalidating before
    // the restoration frame runs; the new branch navigator must consume it.
    fireEvent.click(next)
    expect(setActiveBranch).toHaveBeenCalledWith('last')

    // Simulate the messages pane revalidating: old navigator unmounts,
    // new navigator for the target branch mounts.
    unmount()
    navigatorState.activeBranchId = 'last'
    const { rerender: rerenderDestination } = render(<SiblingNavigator messageId="last" />)
    // A re-render before the restoration frame (fresh `siblings` identity
    // re-runs the consume effect) must not drop the pending restore.
    rerenderDestination(<SiblingNavigator messageId="last" />)

    const nextInNewBranch = nextButton()
    await waitFor(() => expect(nextInNewBranch).toHaveFocus())
    expect(screen.getByText('3/3')).toBeInTheDocument()
  })

  it('ignores a fresh group on the still-mounted source navigator (pagination race)', async () => {
    let resolveSwitch!: () => void
    setActiveBranch.mockImplementation(() => new Promise<void>((resolve) => (resolveSwitch = resolve)))
    navigatorState.activeBranchId = 'current'
    const { unmount, rerender } = render(<SiblingNavigator messageId="current" />)

    const next = nextButton()
    next.focus()
    fireEvent.click(next)
    expect(setActiveBranch).toHaveBeenCalledWith('last')

    // Pagination completes before the branch switch: the source navigator
    // receives a fresh siblings identity that already contains the target.
    // Consuming here would drop the restore when the source then unmounts.
    rerender(<SiblingNavigator messageId="current" />)
    // Let any restoration frame the re-render scheduled run before unmounting.
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))

    // The branch switch lands: source unmounts, destination mounts.
    unmount()
    navigatorState.activeBranchId = 'last'
    render(<SiblingNavigator messageId="last" />)
    resolveSwitch()

    await waitFor(() => expect(nextButton()).toHaveFocus())
    expect(screen.getByText('3/3')).toBeInTheDocument()
  })

  it('does not steal focus the user moved to the composer while switching', async () => {
    let resolveSwitch!: () => void
    setActiveBranch.mockImplementation(() => new Promise<void>((resolve) => (resolveSwitch = resolve)))
    render(
      <>
        <SiblingNavigator messageId="current" />
        <input aria-label="composer" />
      </>
    )

    const next = nextButton()
    next.focus()
    fireEvent.click(next)
    expect(setActiveBranch).toHaveBeenCalledWith('last')

    // The user tabs to the composer while the branch switch is in flight.
    const composer = screen.getByLabelText('composer')
    composer.focus()
    expect(composer).toHaveFocus()

    resolveSwitch()
    // Flush the switch continuation, then the restoration frame.
    await Promise.resolve()
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0))

    expect(composer).toHaveFocus()
  })
})
