import '@testing-library/jest-dom/vitest'
import { mockUsePreference, MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

const toastErrorMock = vi.fn()
const defaultUsePreferenceImplementation = mockUsePreference.getMockImplementation()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args)
  }
}))

import { PrivacyPolicyUpdateGate } from '../PrivacyPolicyUpdateGate'

describe('PrivacyPolicyUpdateGate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    if (defaultUsePreferenceImplementation) {
      mockUsePreference.mockImplementation(defaultUsePreferenceImplementation)
    }
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', '')
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.data_collection.enabled', true)
  })

  it('keeps the notice open for retry and acknowledgement when opening the external policy fails', async () => {
    const user = userEvent.setup()
    const request = vi.mocked(window.api.ipcApi.request)
    request.mockRejectedValueOnce(new Error('Browser unavailable')).mockResolvedValueOnce({ ok: true, data: undefined })
    render(<PrivacyPolicyUpdateGate />)

    const policyButton = screen.getByRole('button', { name: 'privacy_policy_update.policy' })
    await user.click(policyButton)
    expect(toastErrorMock).toHaveBeenCalledWith('privacy_policy.load_failed')

    await user.click(policyButton)
    expect(request).toHaveBeenNthCalledWith(
      2,
      'system.shell.open_external_website',
      'https://cherryai.com/legal/cherrystudio/privacy'
    )
    expect(screen.getByRole('heading', { name: 'privacy_policy_update.title' })).toBeInTheDocument()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe('')
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(true)
  })

  it('does not show the gate when the latest policy is already acknowledged', () => {
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', LATEST_PRIVACY_POLICY_VERSION)

    render(<PrivacyPolicyUpdateGate />)

    expect(screen.queryByRole('heading', { name: 'privacy_policy_update.title' })).not.toBeInTheDocument()
  })

  it('does not block the app when data collection is already disabled', () => {
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.data_collection.enabled', false)

    render(<PrivacyPolicyUpdateGate />)

    expect(screen.queryByRole('heading', { name: 'privacy_policy_update.title' })).not.toBeInTheDocument()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe('')
  })

  it('offers acknowledgement without a decline action and leaves data collection unchanged', async () => {
    const user = userEvent.setup()
    render(<PrivacyPolicyUpdateGate />)

    expect(screen.queryByRole('button', { name: 'common.decline' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'privacy_policy_update.acknowledge' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe(LATEST_PRIVACY_POLICY_VERSION)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(true)
  })

  it('keeps the gate open and reports an error when acknowledgement fails', async () => {
    MockUsePreferenceUtils.mockPreferenceError('app.privacy.policy_version', new Error('write failed'))
    render(<PrivacyPolicyUpdateGate />)

    fireEvent.click(screen.getByRole('button', { name: 'privacy_policy_update.acknowledge' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('privacy_policy_update.acknowledge_failed'))
    expect(screen.getByRole('heading', { name: 'privacy_policy_update.title' })).toBeInTheDocument()
  })

  it('cannot be dismissed with Escape or an outside pointer action', () => {
    render(<PrivacyPolicyUpdateGate />)

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    fireEvent.pointerDown(document.body)

    expect(screen.getByRole('heading', { name: 'privacy_policy_update.title' })).toBeInTheDocument()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe('')
  })
})
