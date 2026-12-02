import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const autoReadMocks = vi.hoisted(() => ({
  setEnabled: vi.fn(async () => undefined),
  setMinChars: vi.fn()
}))

vi.mock('@renderer/services/voice', () => ({
  autoReadService: {
    setEnabled: autoReadMocks.setEnabled,
    setMinChars: autoReadMocks.setMinChars
  }
}))

import { useAutoReadPreferenceSync } from '../useAutoReadPreferenceSync'

describe('useAutoReadPreferenceSync', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.auto_read.enabled', false)
    autoReadMocks.setEnabled.mockClear()
    autoReadMocks.setMinChars.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('syncs the default and updated auto-read enabled and min-chars preferences to autoReadService', () => {
    const { rerender } = renderHook(() => useAutoReadPreferenceSync())

    expect(autoReadMocks.setEnabled).toHaveBeenCalledWith(false)
    expect(autoReadMocks.setMinChars).toHaveBeenCalledWith(10)

    act(() => {
      MockUsePreferenceUtils.setPreferenceValue('feature.voice.auto_read.enabled', true)
      MockUsePreferenceUtils.setPreferenceValue('feature.voice.auto_read.min_chars', 25)
    })
    rerender()

    expect(autoReadMocks.setEnabled).toHaveBeenLastCalledWith(true)
    expect(autoReadMocks.setMinChars).toHaveBeenLastCalledWith(25)
  })
})
