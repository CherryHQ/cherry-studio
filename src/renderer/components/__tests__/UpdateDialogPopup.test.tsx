import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { UpdateInfo } from 'builder-util-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PopupHost } from '@renderer/components/PopupHost'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'
import { appUpdateErrorCodes } from '@shared/ipc/errors/appUpdate'
import { IpcError } from '@shared/ipc/errors/IpcError'

const mocks = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())
vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: (...args: unknown[]) => mocks.request(...args) } }))
vi.stubGlobal('__APP_RELEASE_VERSION__', '2.0.0')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US', resolvedLanguage: 'en-US' } })
}))

import UpdateDialogPopup from '../UpdateDialogPopup'

const releaseInfo = { version: '9.9.9', releaseNotes: 'Bug fixes' } as UpdateInfo

const installCalls = () => mocks.request.mock.calls.filter(([route]) => route === 'app.updater.quit_and_install')

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  cleanup()
  vi.useFakeTimers()
  for (const entry of [...popupService.getSnapshot()]) {
    popupService.settle(entry.instanceId, undefined)
  }
  vi.advanceTimersByTime(POPUP_EXIT_MS)
  vi.useRealTimers()
})

describe('UpdateDialogPopup', () => {
  it('names the release it shows when asking main to install', async () => {
    const user = userEvent.setup()
    mocks.request.mockResolvedValue({
      fromVersion: '2.0.0',
      toVersion: '9.9.9',
      historyStatus: 'unavailable',
      releases: []
    })
    render(<PopupHost />)
    act(() => {
      void UpdateDialogPopup.show({ releaseInfo })
    })

    await user.click(await screen.findByRole('button', { name: 'update.install' }))

    expect(installCalls()).toEqual([['app.updater.quit_and_install', { version: '9.9.9' }]])
  })

  it('keeps a rejected install in the dialog and retries only when the user asks again', async () => {
    const user = userEvent.setup()
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.updater.quit_and_install') throw new Error('quitAndInstall rejected')
      return { fromVersion: '2.0.0', toVersion: '9.9.9', historyStatus: 'unavailable', releases: [] }
    })
    render(<PopupHost />)
    act(() => {
      void UpdateDialogPopup.show({ releaseInfo })
    })

    const install = await screen.findByRole('button', { name: 'update.install' })
    expect(installCalls()).toHaveLength(0)
    await user.click(install)

    expect(installCalls()).toHaveLength(1)
    expect(await screen.findByRole('alert')).toHaveTextContent('update.installFailed')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(installCalls()).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'update.install' }))
    expect(installCalls()).toHaveLength(2)
    expect(screen.getByRole('alert')).toHaveTextContent('update.installFailed')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('asks for a restart when the updater refuses to install again', async () => {
    const user = userEvent.setup()
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.updater.quit_and_install') {
        throw new IpcError(
          appUpdateErrorCodes.APP_UPDATE_RESTART_REQUIRED,
          'The downloaded update could not be installed'
        )
      }
      return { fromVersion: '2.0.0', toVersion: '9.9.9', historyStatus: 'unavailable', releases: [] }
    })
    render(<PopupHost />)
    act(() => {
      void UpdateDialogPopup.show({ releaseInfo })
    })

    await user.click(await screen.findByRole('button', { name: 'update.install' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('update.installRestartRequired')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
