import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  on: vi.fn(),
  runtimeEdition: 'global' as 'cn' | 'global',
  editionChangedHandler: null as ((edition: 'cn' | 'global') => void) | null
}))

vi.mock('@renderer/hooks/useAppUpdateState', () => ({
  useAppUpdateState: () => ({
    appUpdateState: {},
    updateAppUpdateState: vi.fn(),
    checkForUpdate: vi.fn()
  })
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }) }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.request, on: mocks.on }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: vi.fn() }
}))

vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())

import { PopupHost } from '@renderer/components/PopupHost'
import { appEditionService } from '@renderer/services/AppEditionService'

import UpdateDialogPopup from '../UpdateDialogPopup'

/** Drive the runtime region through the production snapshot/event bridge. */
async function setRuntimeEdition(edition: 'cn' | 'global') {
  mocks.runtimeEdition = edition
  if (mocks.editionChangedHandler) {
    mocks.editionChangedHandler(edition)
  } else {
    await appEditionService.initialize()
  }
}

describe('UpdateDialogPopup edition guidance', () => {
  beforeEach(() => {
    // Restore any edition a previous case left in the singleton, then re-arm
    // the IPC bridge mocks for this case.
    mocks.editionChangedHandler?.('global')
    vi.clearAllMocks()
    mocks.on.mockImplementation((route: string, handler: (edition: 'cn' | 'global') => void) => {
      if (route === 'app.edition_changed') mocks.editionChangedHandler = handler
      return () => {}
    })
    mocks.request.mockImplementation(async (route: string) =>
      route === 'app.edition.get' ? mocks.runtimeEdition : null
    )
    vi.stubGlobal('__APP_RELEASE_VERSION__', '2.0.0')
    vi.stubGlobal('__APP_RELEASE_HISTORY__', [])
    // The restored build always packages the unified Global edition; only the
    // runtime region (system region / account) can differ.
    vi.stubGlobal('__APP_EDITION__', 'global')
  })

  it.each([{ runtimeEdition: 'global' as const }, { runtimeEdition: 'cn' as const }])(
    'stays on the installed Global package edition with a $runtimeEdition runtime region',
    async ({ runtimeEdition }) => {
      await i18n.changeLanguage('en-US')
      await setRuntimeEdition(runtimeEdition)
      const user = userEvent.setup()
      render(<PopupHost />)

      act(() => {
        void UpdateDialogPopup.show({
          releaseInfo: {
            version: '9.9.9',
            files: [],
            path: 'app.zip',
            sha512: '',
            releaseDate: '2026-01-01'
          }
        })
      })

      expect(
        await screen.findByText(/This update stays on the installed Global edition package edition/)
      ).toBeInTheDocument()
      expect(screen.queryByText(/installed China edition package edition/)).not.toBeInTheDocument()
      expect(screen.getByText(/Back up in Settings > Data/)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Compare editions' }))

      expect(screen.getByRole('table')).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'China edition' })).toBeInTheDocument()
    }
  )
})
