import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getSelectedGitHubPr, setSelectedGitHubPr, subscribeSelectedGitHubPr } from '../events'

describe('selected GitHub PR store', () => {
  beforeEach(() => {
    setSelectedGitHubPr(null)
  })

  it('stores selection scoped by workspace path so the right panel reads it on mount', () => {
    setSelectedGitHubPr({ workspacePath: '/workspace-a', number: 123 })

    expect(getSelectedGitHubPr('/workspace-a')).toBe(123)
    expect(getSelectedGitHubPr('/workspace-b')).toBeNull()
    expect(getSelectedGitHubPr(undefined)).toBeNull()
  })

  it('notifies workspace subscribers on change and stops after unsubscribe', () => {
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const unsubA = subscribeSelectedGitHubPr('/workspace-a', listenerA)
    const unsubB = subscribeSelectedGitHubPr('/workspace-b', listenerB)

    setSelectedGitHubPr({ workspacePath: '/workspace-a', number: 42 })
    expect(listenerA).toHaveBeenLastCalledWith(42)
    expect(listenerB).toHaveBeenLastCalledWith(null)

    setSelectedGitHubPr(null)
    expect(listenerA).toHaveBeenLastCalledWith(null)

    unsubA()
    unsubB()
    setSelectedGitHubPr({ workspacePath: '/workspace-a', number: 99 })
    expect(listenerA).toHaveBeenCalledTimes(2)
  })
})
