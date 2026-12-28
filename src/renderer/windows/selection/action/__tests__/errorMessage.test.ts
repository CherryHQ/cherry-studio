import { describe, expect, it, vi } from 'vitest'

import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { getSelectionActionErrorMessage } from '../errorMessage'

describe('getSelectionActionErrorMessage', () => {
  it('localizes controlled translate error keys', () => {
    const translate = vi.fn(() => 'Translation model is not configured')

    expect(getSelectionActionErrorMessage(new Error('translate.error.not_configured'), translate)).toBe(
      'Translation model is not configured'
    )
    expect(translate).toHaveBeenCalledWith('translate.error.not_configured')
  })

  it('preserves unknown error messages without translating them', () => {
    const translate = vi.fn((key: string) => key)

    expect(getSelectionActionErrorMessage(new Error('Provider returned an unexpected response'), translate)).toBe(
      'Provider returned an unexpected response'
    )
    expect(translate).not.toHaveBeenCalled()
  })

  it('localizes PROVIDER_DISABLED stream admission rejections instead of showing the raw code', () => {
    const translate = vi.fn((key: string) =>
      key === 'error.provider_disabled' ? 'This provider is disabled. Enable it in Settings.' : key
    )
    const error = new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, 'PROVIDER_DISABLED', {
      reason: 'PROVIDER_DISABLED',
      providerId: 'cherryin',
      modelId: 'cherryin::deepseek/deepseek-v4-flash'
    })

    expect(getSelectionActionErrorMessage(error, translate)).toBe('This provider is disabled. Enable it in Settings.')
    expect(translate).toHaveBeenCalledWith('error.provider_disabled')
  })
})
