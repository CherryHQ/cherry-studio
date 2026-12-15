import {
  mockUseMultiplePreferences,
  mockUsePreference,
  MockUsePreferenceUtils
} from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import type { PreferenceKeyType } from '@shared/data/preference/preferenceTypes'

import { MAX_CUSTOM_CA_FILES, PluginCustomCaSettings } from '../PluginCustomCaSettings'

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
const defaultMultiPreferenceImplementation = mockUseMultiplePreferences.getMockImplementation()!

describe('PluginCustomCaSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.plugins.custom_ca.enabled': false,
      'feature.plugins.custom_ca.cert_paths': [],
      'feature.plugins.custom_ca.pinned_fingerprints': []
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
    mockUseMultiplePreferences.mockImplementation((keys: Record<string, PreferenceKeyType>) => {
      const [initial] = defaultMultiPreferenceImplementation(keys)
      const [values, setValues] = useState(initial)
      return [
        values,
        async (updates: Record<string, unknown>) => {
          const prefUpdates: Record<string, unknown> = {}
          for (const [alias, value] of Object.entries(updates)) {
            const prefKey = keys[alias]
            if (prefKey) prefUpdates[prefKey] = value
          }
          MockUsePreferenceUtils.setMultiplePreferenceValues(prefUpdates)
          setValues((prev) => ({ ...prev, ...updates }))
        }
      ]
    })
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

  it('requires explicit confirmation with full certificate details before persisting paths and pinned fingerprints', async () => {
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

    const fullFingerprint =
      'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
    // Valid certificate file -> shows confirmation panel with full details WITHOUT persisting yet
    fileSelectMock.mockResolvedValueOnce([{ path: '/etc/ssl/corp-root.pem' }])
    ipcRequestMock.mockResolvedValueOnce({
      filePath: '/etc/ssl/corp-root.pem',
      certificates: [
        {
          subject: 'CN=Corp Root CA',
          issuer: 'CN=Corp Issuer CA',
          validTo: 'Dec 31 23:59:59 2030 GMT',
          fingerprint256: fullFingerprint,
          isCa: false
        }
      ]
    })

    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.add' }))
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'settings.plugins.custom_ca.confirm_title' })).toBeInTheDocument()
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([])
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.pinned_fingerprints')).toEqual([])
    expect(screen.getByText(/CN=Corp Root CA/)).toBeInTheDocument()
    expect(screen.getByText(/CN=Corp Issuer CA/)).toBeInTheDocument()
    expect(screen.getByText(new RegExp(fullFingerprint))).toBeInTheDocument()
    expect(screen.getByText('settings.plugins.custom_ca.not_ca_warning')).toBeInTheDocument()

    // Cancel discards pending inspection without persisting
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(screen.queryByRole('region', { name: 'settings.plugins.custom_ca.confirm_title' })).not.toBeInTheDocument()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([])

    // Select again and Confirm -> persists BOTH cert_paths and full pinned_fingerprints
    fileSelectMock.mockResolvedValueOnce([{ path: '/etc/ssl/corp-root.pem' }])
    ipcRequestMock.mockResolvedValueOnce({
      filePath: '/etc/ssl/corp-root.pem',
      certificates: [
        {
          subject: 'CN=Corp Root CA',
          issuer: 'CN=Corp Issuer CA',
          validTo: 'Dec 31 23:59:59 2030 GMT',
          fingerprint256: fullFingerprint,
          isCa: true
        }
      ]
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.add' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'settings.plugins.custom_ca.confirm_add' })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.confirm_add' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([
        '/etc/ssl/corp-root.pem'
      ])
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.pinned_fingerprints')).toEqual([
      fullFingerprint
    ])
    expect(screen.getByText('/etc/ssl/corp-root.pem')).toBeInTheDocument()
    expect(screen.getByText(new RegExp(fullFingerprint))).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.clear' })).toBeEnabled()

    // Remove button removes both path and exclusive fingerprint
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.plugins.custom_ca.remove:{"path":"/etc/ssl/corp-root.pem"}' })
    )
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([])
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.pinned_fingerprints')).toEqual([])

    // Add again and verify Clear button empties all paths & fingerprints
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
      expect(screen.getByRole('button', { name: 'settings.plugins.custom_ca.confirm_add' })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.confirm_add' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([
        '/etc/ssl/corp-2.crt'
      ])
    })

    fireEvent.click(screen.getByRole('button', { name: 'common.clear' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([])
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.pinned_fingerprints')).toEqual([])
  })

  it('enforces the MAX_CUSTOM_CA_FILES (16) limit before opening file selection', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.plugins.custom_ca.enabled': true,
      'feature.plugins.custom_ca.cert_paths': Array.from(
        { length: MAX_CUSTOM_CA_FILES },
        (_, i) => `/etc/ssl/ca-${i}.pem`
      ),
      'feature.plugins.custom_ca.pinned_fingerprints': ['AA:BB']
    })

    render(<PluginCustomCaSettings />)
    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.add' }))

    expect(fileSelectMock).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith({
      title: 'settings.plugins.custom_ca.max_files:{"max":16}'
    })
  })

  it('preserves concurrent removal when confirming a pending certificate addition', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.plugins.custom_ca.enabled': true,
      'feature.plugins.custom_ca.cert_paths': ['/etc/ssl/ca-a.pem'],
      'feature.plugins.custom_ca.pinned_fingerprints': ['AA:11']
    })

    let releaseFirstWrite!: () => void
    const firstWriteBlocked = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve
    })
    let firstWrite = true
    mockUseMultiplePreferences.mockImplementation((keys: Record<string, PreferenceKeyType>) => {
      const [initial] = defaultMultiPreferenceImplementation(keys)
      const [values, setValues] = useState(initial)
      return [
        values,
        async (updates: Record<string, unknown>) => {
          if (firstWrite) {
            firstWrite = false
            await firstWriteBlocked
          }
          const prefUpdates: Record<string, unknown> = {}
          for (const [alias, value] of Object.entries(updates)) {
            const prefKey = keys[alias]
            if (prefKey) prefUpdates[prefKey] = value
          }
          MockUsePreferenceUtils.setMultiplePreferenceValues(prefUpdates)
          setValues((prev) => ({ ...prev, ...updates }))
        }
      ]
    })

    ipcRequestMock.mockImplementation(async (_channel: string, req: { filePath: string }) => ({
      filePath: req.filePath,
      certificates: [
        {
          subject: req.filePath.includes('ca-a') ? 'CN=CA A' : 'CN=CA B',
          issuer: 'CN=Root',
          validTo: 'Dec 31 23:59:59 2030 GMT',
          fingerprint256: req.filePath.includes('ca-a') ? 'AA:11' : 'BB:22',
          isCa: true
        }
      ]
    }))

    render(<PluginCustomCaSettings />)
    await waitFor(() => {
      expect(screen.getByText(/CN=CA A/)).toBeInTheDocument()
    })

    fileSelectMock.mockResolvedValueOnce([{ path: '/etc/ssl/ca-b.pem' }])
    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.add' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'settings.plugins.custom_ca.confirm_add' })).toBeInTheDocument()
    })

    // Trigger removal of ca-a while confirm of ca-b is queued immediately behind it before writes finish
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.plugins.custom_ca.remove:{"path":"/etc/ssl/ca-a.pem"}' })
    )
    fireEvent.click(screen.getByRole('button', { name: 'settings.plugins.custom_ca.confirm_add' }))

    releaseFirstWrite()

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([
        '/etc/ssl/ca-b.pem'
      ])
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.pinned_fingerprints')).toEqual([
      'BB:22'
    ])
  })

  it('commits cert_paths and pinned_fingerprints in a single atomic batch and preserves both when removal fails', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'feature.plugins.custom_ca.enabled': true,
      'feature.plugins.custom_ca.cert_paths': ['/etc/ssl/ca-a.pem'],
      'feature.plugins.custom_ca.pinned_fingerprints': ['AA:11']
    })

    const batchUpdates: Array<Record<string, unknown>> = []
    mockUseMultiplePreferences.mockImplementation((keys: Record<string, PreferenceKeyType>) => {
      const [initial] = defaultMultiPreferenceImplementation(keys)
      const [values] = useState(initial)
      return [
        values,
        async (updates: Record<string, unknown>) => {
          batchUpdates.push(updates)
          throw new Error('simulated atomic setMultiple failure')
        }
      ]
    })

    ipcRequestMock.mockResolvedValueOnce({
      filePath: '/etc/ssl/ca-a.pem',
      certificates: [
        {
          subject: 'CN=CA A',
          issuer: 'CN=Root',
          validTo: 'Dec 31 23:59:59 2030 GMT',
          fingerprint256: 'AA:11',
          isCa: true
        }
      ]
    })

    render(<PluginCustomCaSettings />)
    await waitFor(() => {
      expect(screen.getByText(/CN=CA A/)).toBeInTheDocument()
    })

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.plugins.custom_ca.remove:{"path":"/etc/ssl/ca-a.pem"}' })
    )

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith({ title: 'simulated atomic setMultiple failure' })
    })
    expect(batchUpdates).toEqual([{ pinnedFingerprints: [], certPaths: [] }])
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.cert_paths')).toEqual([
      '/etc/ssl/ca-a.pem'
    ])
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.plugins.custom_ca.pinned_fingerprints')).toEqual([
      'AA:11'
    ])
  })
})
