import { act, renderHook, waitFor } from '@testing-library/react'
import type { ProgressInfo, UpdateInfo } from 'builder-util-runtime'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AppEventSchemas } from '@shared/ipc/schemas/app'

const GITHUB_RELEASES_URL = 'https://github.com/CherryHQ/cherry-studio/releases'

const currentPayload: AppEventSchemas['app.updater.not_available'] = { isCurrent: true }

const withheldPayload: AppEventSchemas['app.updater.not_available'] = { isCurrent: false }

const mocks = vi.hoisted(() => ({
  appUpdateState: { manualCheck: false },
  handlers: new Map<string, (payload: unknown) => void>(),
  ipcRequest: vi.fn(),
  loggerError: vi.fn(),
  notificationSend: vi.fn(),
  popupConfirm: vi.fn(),
  popupInfo: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  updateAppUpdateState: vi.fn(),
  updateDialogShow: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ error: mocks.loggerError })
  }
}))

vi.mock('@renderer/hooks/useAppUpdateState', () => ({
  useAppUpdateState: () => ({
    appUpdateState: mocks.appUpdateState,
    updateAppUpdateState: mocks.updateAppUpdateState
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest },
  useIpcOn: (event: string, handler: (payload: unknown) => void) => {
    mocks.handlers.set(event, handler)
  }
}))

vi.mock('@renderer/services/notification', () => ({
  notificationService: { send: mocks.notificationSend }
}))

vi.mock('@renderer/services/popup', () => ({
  popup: { confirm: mocks.popupConfirm, info: mocks.popupInfo }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { success: mocks.toastSuccess, warning: mocks.toastWarning }
}))

vi.mock('@renderer/utils/uuid', () => ({
  uuid: () => 'notification-id'
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { version?: string }) => (options?.version ? `${key}:${options.version}` : key)
  })
}))

vi.mock('@renderer/components/UpdateDialogPopup', () => ({
  default: { show: mocks.updateDialogShow }
}))

import { getManualUpdateErrorMessageKey, useAppUpdateHandler } from '../useAppUpdateHandler'

const releaseInfo: UpdateInfo = {
  version: '2.1.0',
  files: [],
  path: 'Cherry-Studio.dmg',
  sha512: 'checksum',
  releaseDate: '2026-07-30T00:00:00.000Z'
}

const progress: ProgressInfo = {
  bytesPerSecond: 1024,
  delta: 2048,
  percent: 100,
  total: 2048,
  transferred: 2048
}

function emit<E extends keyof AppEventSchemas>(event: E, payload: AppEventSchemas[E]) {
  const handler = mocks.handlers.get(event)
  if (!handler) {
    throw new Error(`Missing handler for ${event}`)
  }
  act(() => handler(payload))
}

describe('useAppUpdateHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    mocks.appUpdateState.manualCheck = false
    mocks.popupConfirm.mockResolvedValue(false)
    mocks.ipcRequest.mockResolvedValue(undefined)
  })

  it('updates download state without duplicating the main-owned version notification', () => {
    renderHook(() => useAppUpdateHandler())

    emit('app.updater.available', releaseInfo)
    emit('app.updater.download_progress', progress)

    expect(mocks.notificationSend).not.toHaveBeenCalled()
    expect(mocks.updateAppUpdateState).toHaveBeenNthCalledWith(1, {
      checking: false,
      downloading: true,
      info: releaseInfo,
      available: true,
      lastErrorKey: null
    })
    expect(mocks.updateAppUpdateState).toHaveBeenNthCalledWith(2, {
      downloading: false,
      downloadProgress: 100
    })
  })

  it('uses the latest manual-check state to surface no-update and downloaded results', async () => {
    const { rerender } = renderHook(() => useAppUpdateHandler())

    emit('app.updater.not_available', currentPayload)
    emit('app.updater.downloaded', releaseInfo)

    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.updateDialogShow).not.toHaveBeenCalled()

    mocks.appUpdateState.manualCheck = true
    rerender()

    emit('app.updater.not_available', currentPayload)
    emit('app.updater.downloaded', releaseInfo)

    expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith('settings.about.updateNotAvailable')
    await waitFor(() => expect(mocks.updateDialogShow).toHaveBeenCalledExactlyOnceWith({ releaseInfo }))
    expect(mocks.updateAppUpdateState).toHaveBeenCalledWith({
      downloading: false,
      info: releaseInfo,
      downloaded: true,
      lastErrorKey: null
    })
  })

  it('never reports a withheld feed as up to date and offers the manual download', async () => {
    mocks.popupConfirm.mockResolvedValue(true)
    mocks.appUpdateState.manualCheck = true
    renderHook(() => useAppUpdateHandler())

    emit('app.updater.not_available', withheldPayload)

    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(mocks.popupConfirm).toHaveBeenCalledExactlyOnceWith({
        title: 'settings.about.updateError',
        content: 'settings.about.updateNotPublished',
        okText: 'settings.about.releases.button',
        cancelText: 'common.cancel',
        icon: null
      })
    )
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledExactlyOnceWith('system.shell.open_website', GITHUB_RELEASES_URL)
    )
  })

  it('stays on the withheld explanation when the user dismisses the download offer', async () => {
    mocks.popupConfirm.mockResolvedValue(false)
    mocks.appUpdateState.manualCheck = true
    renderHook(() => useAppUpdateHandler())

    emit('app.updater.not_available', withheldPayload)

    await waitFor(() => expect(mocks.popupConfirm).toHaveBeenCalledOnce())
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
  })

  it('stays silent about a withheld feed for background checks', () => {
    renderHook(() => useAppUpdateHandler())

    emit('app.updater.not_available', withheldPayload)

    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.popupConfirm).not.toHaveBeenCalled()
    expect(mocks.updateAppUpdateState).toHaveBeenCalledWith({ checking: false, manualCheck: false, lastErrorKey: null })
  })

  it('fails closed to the up-to-date toast on a version-skewed void payload', () => {
    mocks.appUpdateState.manualCheck = true
    renderHook(() => useAppUpdateHandler())

    emit('app.updater.not_available', undefined as unknown as AppEventSchemas['app.updater.not_available'])

    expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith('settings.about.updateNotAvailable')
    expect(mocks.popupConfirm).not.toHaveBeenCalled()
  })

  it('always resets failures but only interrupts a manual check with an error popup', () => {
    const { rerender } = renderHook(() => useAppUpdateHandler())

    emit('app.updater.error', new Error('background failure'))
    expect(mocks.popupInfo).not.toHaveBeenCalled()
    expect(mocks.updateAppUpdateState).toHaveBeenLastCalledWith(
      expect.objectContaining({
        lastErrorKey: 'settings.about.updateError'
      })
    )

    mocks.appUpdateState.manualCheck = true
    rerender()
    emit('app.updater.error', new Error('manual failure'))

    expect(mocks.updateAppUpdateState).toHaveBeenLastCalledWith({
      checking: false,
      downloading: false,
      downloadProgress: 0,
      manualCheck: false,
      lastErrorKey: 'settings.about.updateError'
    })
    expect(mocks.popupInfo).toHaveBeenCalledExactlyOnceWith({
      title: 'settings.about.updateError',
      content: 'settings.about.updateError',
      icon: null
    })
  })

  it('maps unpublished 503 bodies to a friendly message instead of the raw HTTP response', () => {
    mocks.appUpdateState.manualCheck = true
    renderHook(() => useAppUpdateHandler())

    emit(
      'app.updater.error',
      new Error('HttpError: 503\nnot_published\nCannot download https://releases.cherry-ai.com/latest.yml')
    )

    expect(mocks.popupInfo).toHaveBeenCalledExactlyOnceWith({
      title: 'settings.about.updateError',
      content: 'settings.about.updateNotPublished',
      icon: null
    })
  })

  it.each([
    'net::ERR_NAME_NOT_RESOLVED',
    'net::ERR_CONNECTION_REFUSED',
    'net::ERR_CERT_AUTHORITY_INVALID',
    'net::ERR_PROXY_CONNECTION_FAILED',
    'net::ERR_UNSAFE_PORT'
  ])('shows a non-blocking network warning toast instead of the generic popup for manual %s', (message) => {
    mocks.appUpdateState.manualCheck = true
    renderHook(() => useAppUpdateHandler())

    emit('app.updater.error', new Error(message))

    expect(mocks.updateAppUpdateState).toHaveBeenLastCalledWith({
      checking: false,
      downloading: false,
      downloadProgress: 0,
      manualCheck: false,
      lastErrorKey: null
    })
    expect(mocks.popupInfo).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledExactlyOnceWith('error.diagnosis.network')
  })

  it('stays silent and clears lastErrorKey for background Chromium net errors', () => {
    renderHook(() => useAppUpdateHandler())

    emit('app.updater.error', new Error('net::ERR_CONNECTION_CLOSED'))

    expect(mocks.updateAppUpdateState).toHaveBeenLastCalledWith({
      checking: false,
      downloading: false,
      downloadProgress: 0,
      manualCheck: false,
      lastErrorKey: null
    })
    expect(mocks.popupInfo).not.toHaveBeenCalled()
    expect(mocks.toastWarning).not.toHaveBeenCalled()
  })

  it.each([new TypeError('net::ERR_CONNECTION_REFUSED'), new Error('net::ERR_INVALID_URL')])(
    'keeps the generic error popup for non-network defect or config error %s',
    (error) => {
      mocks.appUpdateState.manualCheck = true
      renderHook(() => useAppUpdateHandler())

      emit('app.updater.error', error)

      expect(mocks.updateAppUpdateState).toHaveBeenLastCalledWith({
        checking: false,
        downloading: false,
        downloadProgress: 0,
        manualCheck: false,
        lastErrorKey: 'settings.about.updateError'
      })
      expect(mocks.popupInfo).toHaveBeenCalledExactlyOnceWith({
        title: 'settings.about.updateError',
        content: 'settings.about.updateError',
        icon: null
      })
      expect(mocks.toastWarning).not.toHaveBeenCalled()
    }
  )
})

describe('getManualUpdateErrorMessageKey', () => {
  it('classifies unpublished release artifacts without exposing the updater body', () => {
    expect(getManualUpdateErrorMessageKey(new Error('503 not_published'))).toBe('settings.about.updateNotPublished')
    expect(getManualUpdateErrorMessageKey(new Error('HttpError: 503 Cannot find latest.yml'))).toBe(
      'settings.about.updateNotPublished'
    )
    expect(
      getManualUpdateErrorMessageKey(new Error('<html>503 not_published</html>\nPlease report this issue to GitHub'))
    ).toBe('settings.about.updateNotPublished')
  })

  it('falls back to the generic update error for unrelated failures', () => {
    expect(getManualUpdateErrorMessageKey(new Error('manual failure'))).toBe('settings.about.updateError')
    expect(getManualUpdateErrorMessageKey(new Error('ENOTFOUND releases.cherry-ai.com'))).toBe(
      'settings.about.updateError'
    )
    expect(getManualUpdateErrorMessageKey(undefined)).toBe('settings.about.updateError')
  })
})
