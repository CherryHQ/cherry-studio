import { mockUsePreference, MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import type { PreferenceKeyType } from '@shared/data/preference/preferenceTypes'

import { PluginCustomCaSettings } from '../PluginCustomCaSettings'

const { ipcRequestMock, fileSelectMock } = vi.hoisted(() => ({
  ipcRequestMock: vi.fn(),
  fileSelectMock: vi.fn()
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => (options ? `${key}:${JSON.stringify(options)}` : key)
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: ipcRequestMock
  }
}))

const defaultPreferenceImplementation = mockUsePreference.getMockImplementation()!

describe('PluginCustomCaSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.plugins.custom_ca.enabled': false,
      'feature.plugins.custom_ca.cert_paths': []
    })
    mockUsePreference.mockImplementation(((key: PreferenceKeyType) => {
      const [initial] = defaultPreferenceImplementation(key)
      const [value, setValue] = useState(initial)
      return [
        value,
        async (next: unknown) => {
          MockUsePreferenceUtils.setPreferenceValue(key, next)
          setValue(next)
        }
      ]
    }) as typeof defaultPreferenceImplementation)
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        file: {
          select: fileSelectMock
        }
      }
    })
    vi.spyOn(toast, 'error').mockImplementation(() => '')
  })

  it('defaults to disabled without making IPC requests and persists adding, inspecting, removing, and clearing CA files', async () => {
    render(<PluginCustomCaSettings />)

    const toggle = screen.getByRole('switch', { name: 'settings.plugins.custom_ca.title' })
    expect(toggle).not.toBeChecked()
    expect(ipcRequestMock).not.toHaveBeenCalled()
    expect(screen.queryByText('settings.plugins.custom_ca.files_title')).not.toBeInTheDocument()

    // Enable custom CA toggle
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.enabled')).toBe(true)
    })

    const clearBtn = screen.getByRole('button', { name: 'common.clear' })
    expect(clearBtn).toBeDisabled()

    // Invalid file selected -> shows error toast and does NOT persist path
    fileSelectMock.mockResolvedValueOnce([{ path: '/tmp/broken.pem' }])
    ipcRequestMock.mockRejectedValueOnce(new Error('Invalid X.509 certificate PEM'))
    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.add' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled()
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([])

    // Valid certificate file -> persists path and displays subject metadata
    fileSelectMock.mockResolvedValueOnce([{ path: '/etc/ssl/corp-root.pem' }])
    ipcRequestMock.mockResolvedValueOnce({
      filePath: '/etc/ssl/corp-root.pem',
      certificates: [
        {
          subject: 'CN=Corp Root CA',
          issuer: 'CN=Corp Root CA',
          validTo: 'Dec 31 23:59:59 2030 GMT',
          fingerprint256: 'AA:BB:CC:DD:EE:FF:00:11:22:33',
          isCa: true
        }
      ]
    })

    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.add' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([
        '/etc/ssl/corp-root.pem'
      ])
    })
    expect(screen.getByText('/etc/ssl/corp-root.pem')).toBeInTheDocument()
    expect(screen.getByText(/CN=Corp Root CA/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.clear' })).toBeEnabled()

    // Remove button removes individual path; Clear button clears remaining list
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.plugins.custom_ca.remove:{"path":"/etc/ssl/corp-root.pem"}' })
    )
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([])
    })

    // Add again and verify Clear button empties all paths
    fileSelectMock.mockResolvedValueOnce([{ path: '/etc/ssl/corp-2.crt' }])
    ipcRequestMock.mockResolvedValueOnce({
      filePath: '/etc/ssl/corp-2.crt',
      certificates: [
        {
          subject: 'CN=Corp CA 2',
          issuer: 'CN=Corp CA 2',
          validTo: 'Dec 31 23:59:59 2030 GMT',
          fingerprint256: '11:22:33:44:55',
          isCa: true
        }
      ]
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.add' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([
        '/etc/ssl/corp-2.crt'
      ])
    })

    fireEvent.click(screen.getByRole('button', { name: 'common.clear' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([])
    })
  })
})
