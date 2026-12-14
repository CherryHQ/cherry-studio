import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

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
  ipcApi: { request: vi.fn(async () => null), on: vi.fn(() => () => {}) }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: vi.fn() }
}))

vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())

import { PopupHost } from '@renderer/components/PopupHost'

import UpdateDialogPopup from '../UpdateDialogPopup'

describe('UpdateDialogPopup edition guidance', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('__APP_RELEASE_VERSION__', '2.0.0')
    vi.stubGlobal('__APP_RELEASE_HISTORY__', [])
    vi.stubGlobal('__APP_EDITION__', 'global')
  })

  it.each([
    ['global', 'Global edition'],
    ['cn', 'China edition']
  ] as const)(
    'stays on the installed %s package edition and offers the comparison without leaving the flow',
    async (edition, label) => {
      vi.stubGlobal('__APP_EDITION__', edition)
      await i18n.changeLanguage('en-US')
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
        await screen.findByText(new RegExp(`This update stays on the installed ${label} package edition`))
      ).toBeInTheDocument()
      expect(screen.getByText(/Back up in Settings > Data/)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Compare editions' }))

      expect(screen.getByRole('table')).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'China edition' })).toBeInTheDocument()
    }
  )
})
