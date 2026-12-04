import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getSelectedDiff, setSelectedDiff, subscribeSelectedDiff } from '../events'

describe('selected diff store', () => {
  beforeEach(() => {
    setSelectedDiff(null)
  })

  it('keeps the last pick readable synchronously so a panel mounted later still sees it', () => {
    setSelectedDiff({ workspacePath: '/workspace', path: 'src/app.ts' })

    expect(getSelectedDiff()).toEqual({ workspacePath: '/workspace', path: 'src/app.ts' })
  })

  it('notifies subscribers on every change and stops after unsubscribe', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeSelectedDiff(listener)

    setSelectedDiff({ workspacePath: '/workspace', path: 'src/app.ts' })
    setSelectedDiff(null)
    expect(listener).toHaveBeenNthCalledWith(1, { workspacePath: '/workspace', path: 'src/app.ts' })
    expect(listener).toHaveBeenNthCalledWith(2, null)

    unsubscribe()
    setSelectedDiff({ workspacePath: '/workspace', path: 'src/other.ts' })
    expect(listener).toHaveBeenCalledTimes(2)
  })
})
