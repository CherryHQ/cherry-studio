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

const setActiveBranch = vi.fn()

vi.mock('../../MessageListProvider', () => ({
  useMessageListActions: () => ({
    setActiveBranch,
    notifyError: vi.fn()
  }),
  useMessageListUi: () => ({
    getMessageSiblings: () => ({
      group: [
        { id: 'first', preview: 'First branch' },
        { id: 'current', preview: 'Current branch' },
        { id: 'last', preview: 'Last branch' }
      ],
      activeIndex: 1
    })
  })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  __testResetPendingSiblingNavigatorFocus()
})

describe('SiblingNavigator focus return (fix/26145)', () => {
  it('keeps focus on Next after switching branches', async () => {
    setActiveBranch.mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(<SiblingNavigator messageId="current" />)

    const next = document.querySelector('[data-sibling-nav="next"]') as HTMLButtonElement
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

    const next = document.querySelector('[data-sibling-nav="next"]') as HTMLButtonElement
    next.focus()
    // Sync click + immediate unmount simulates the pane revalidating before
    // the restoration frame runs; the new branch navigator must consume it.
    fireEvent.click(next)

    // Simulate the messages pane revalidating: old navigator unmounts,
    // new navigator for the target branch mounts.
    unmount()
    const { rerender } = render(<SiblingNavigator messageId="last" />)
    // A re-render before the restoration frame (fresh `siblings` identity
    // re-runs the consume effect) must not cancel the pending restore.
    rerender(<SiblingNavigator messageId="last" />)

    const nextInNewBranch = document.querySelector('[data-sibling-nav="next"]') as HTMLButtonElement
    await waitFor(() => expect(nextInNewBranch).toHaveFocus())
    expect(screen.getByText('2/3')).toBeInTheDocument()
  })
})
