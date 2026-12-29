import { beforeEach, describe, expect, it, vi } from 'vitest'

import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const mocks = vi.hoisted(() => ({
  toastWarning: vi.fn(),
  openSettingsTab: vi.fn()
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { warning: mocks.toastWarning }
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openSettingsTab: mocks.openSettingsTab
}))

import { notifyProviderDisabledError } from '../providerDisabledToast'

describe('notifyProviderDisabledError', () => {
  beforeEach(() => {
    mocks.toastWarning.mockReset()
    mocks.openSettingsTab.mockReset()
  })

  it('returns false and does not toast for non-PROVIDER_DISABLED errors', () => {
    const t = (key: string) => key

    expect(notifyProviderDisabledError(new Error('network timeout'), t)).toBe(false)
    expect(mocks.toastWarning).not.toHaveBeenCalled()
  })

  it('shows localized provider_disabled warning with configure deep-link for PROVIDER_DISABLED errors', () => {
    const t = (key: string) => key
    const error = new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, 'PROVIDER_DISABLED', {
      reason: 'PROVIDER_DISABLED',
      providerId: 'cherryin',
      modelId: 'cherryin::deepseek/deepseek-v4-flash'
    })

    expect(notifyProviderDisabledError(error, t)).toBe(true)
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'error.provider_disabled',
        description: 'deepseek/deepseek-v4-flash',
        action: expect.objectContaining({ label: 'toast.error.configure' })
      })
    )
    mocks.toastWarning.mock.lastCall![0].action.onClick()
    expect(mocks.openSettingsTab).toHaveBeenCalledWith('/settings/provider?id=cherryin')
  })

  it('recognizes serialized AiStreamAdmissionError payloads carried by topic projection', () => {
    const t = (key: string) => key
    const serialized = {
      name: 'AiStreamAdmissionError',
      message: 'PROVIDER_DISABLED',
      stack: null,
      reason: 'PROVIDER_DISABLED',
      providerId: 'openai',
      modelId: 'openai::gpt-4o',
      i18nKey: 'provider_disabled'
    }

    expect(notifyProviderDisabledError(serialized, t)).toBe(true)
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'error.provider_disabled',
        description: 'gpt-4o',
        action: expect.objectContaining({ label: 'toast.error.configure' })
      })
    )
    mocks.toastWarning.mock.lastCall![0].action.onClick()
    expect(mocks.openSettingsTab).toHaveBeenCalledWith('/settings/provider?id=openai')
  })
})
