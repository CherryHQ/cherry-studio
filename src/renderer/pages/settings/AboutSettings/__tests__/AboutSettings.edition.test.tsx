import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18nextModule from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

vi.unmock('@cherrystudio/ui')

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  request: vi.fn(),
  on: vi.fn(),
  search: {} as Record<string, unknown>,
  showDoctor: vi.fn(),
  editionChangedHandler: null as ((edition: 'cn' | 'global') => void) | null
}))

vi.mock('@renderer/components/doctor', () => ({
  DoctorPopup: { show: (...args: unknown[]) => mocks.showDoctor(...args) }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.request, on: mocks.on }
}))

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: '/settings/about' }),
  useNavigate: () => mocks.navigate,
  useSearch: () => mocks.search
}))

vi.mock('@renderer/hooks/useAppUpdateState', () => ({
  useAppUpdateState: () => ({
    appUpdateState: {
      available: false,
      checking: false,
      downloaded: false,
      downloading: false,
      downloadProgress: 0,
      info: null
    },
    updateAppUpdateState: vi.fn(),
    checkForUpdate: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useMiniAppPopup', () => ({
  useMiniAppPopup: () => ({ openSmartMiniApp: vi.fn() })
}))

vi.mock('@renderer/hooks/useOpenReleaseNotes', () => ({
  useOpenReleaseNotes: () => vi.fn()
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/components/UpdateDialogPopup', () => ({
  default: { show: vi.fn() }
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18nextModule>()),
  useTranslation: () => ({
    i18n,
    t: (key: string, opts?: Record<string, unknown>) => (opts?.edition ? `${key}:${String(opts.edition)}` : key)
  })
}))

vi.mock('@renderer/components/icons/LogoAvatar', () => ({
  default: ({ logo, alt }: { logo: string; alt?: string }) => <img src={logo} alt={alt} />
}))

import { appEditionService } from '@renderer/services/AppEditionService'

import { AboutSettings } from '..'

afterEach(() => {
  cleanup()
  // The edition singleton caches its resolved edition and init promise. Restore
  // the observable region through the production edition_changed event so test
  // order cannot leak a China snapshot into the Global cases.
  mocks.editionChangedHandler?.('global')
  MockUsePreferenceUtils.resetMocks()
})

async function renderAboutSettings() {
  render(<AboutSettings />)
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('app.get_info'))
}

describe('AboutSettings edition section', () => {
  beforeEach(() => {
    mocks.editionChangedHandler?.('global')
    vi.clearAllMocks()
    mocks.on.mockImplementation((route: string, handler: (edition: 'cn' | 'global') => void) => {
      if (route === 'app.edition_changed') mocks.editionChangedHandler = handler
      return () => {}
    })
    vi.stubGlobal('__APP_EDITION__', 'global')
    mocks.search = {}
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { isPortable: false, version: '2.0.0' }
      if (route === 'app.edition.get') return 'global'
      return undefined
    })
    MockUsePreferenceUtils.resetMocks()
  })

  it('indexes the edition comparison for settings search', async () => {
    const { entries } = await import('../about.search')
    expect(entries.map((entry) => entry.anchorId)).toContain('edition')
  })

  it('shows the current edition, switching impact, and backup guidance', async () => {
    await renderAboutSettings()

    expect(screen.getByRole('heading', { name: 'settings.about.edition.label' })).toBeInTheDocument()
    // Interpolation is preserved: the runtime region edition flows into the label key.
    expect(screen.getByText('settings.about.edition.current:settings.about.edition.global')).toBeInTheDocument()
    expect(screen.getByText('settings.about.edition.currentNote')).toBeInTheDocument()
    expect(screen.getByText('settings.about.edition.switchCrossWarning')).toBeInTheDocument()
    expect(screen.getByText('settings.about.edition.switchBackupHint')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.about.edition.compare.action' })).toBeInTheDocument()
  })

  it('warns portable installs that a different folder starts a fresh profile', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { isPortable: true, version: '2.0.0' }
      if (route === 'app.edition.get') return 'global'
      return undefined
    })
    await renderAboutSettings()

    await waitFor(() => expect(screen.getByText('settings.about.edition.switchPortableWarning')).toBeInTheDocument())
    expect(screen.queryByText('settings.about.edition.switchCrossWarning')).not.toBeInTheDocument()
  })

  it('reflects the China runtime region edition in the current label', async () => {
    // Unified package build: the displayed edition follows the runtime region
    // snapshot, not the compiled package fallback.
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { isPortable: false, version: '2.0.0' }
      if (route === 'app.edition.get') return 'cn'
      return undefined
    })
    await renderAboutSettings()
    await act(async () => {
      await appEditionService.initialize()
    })

    expect(screen.getByText('settings.about.edition.current:settings.about.edition.cn')).toBeInTheDocument()
  })

  it('navigates to backup settings from the edition section', async () => {
    const user = userEvent.setup()
    await renderAboutSettings()

    await user.click(screen.getByRole('button', { name: 'settings.general.backup.button' }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/settings/data' })
  })
})
