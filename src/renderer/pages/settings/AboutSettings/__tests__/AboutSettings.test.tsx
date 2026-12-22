import '@testing-library/jest-dom/vitest'
import { mockUsePreference, MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { UpdateInfo } from 'builder-util-runtime'
import type * as ReactI18nextModule from 'react-i18next'
import type * as StreamdownModule from 'streamdown'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'
import i18n from '@renderer/i18n/resolver'
import { appUpdateCheckService } from '@renderer/services/AppUpdateCheckService'
import { type PreferenceKeyType, UpgradeChannel } from '@shared/data/preference/preferenceTypes'

vi.unmock('@cherrystudio/ui')

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  request: vi.fn(),
  search: {} as Record<string, unknown>,
  showDoctor: vi.fn(),
  updateAppUpdateState: vi.fn(),
  updateInfo: null as UpdateInfo | null,
  useRealI18n: false
}))

vi.mock('@renderer/components/doctor', () => ({
  DoctorPopup: { show: (...args: unknown[]) => mocks.showDoctor(...args) }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.request }
}))

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: '/settings/about' }),
  useNavigate: () => mocks.navigate,
  useSearch: () => mocks.search
}))

vi.mock('@renderer/hooks/useAppUpdateState', () => ({
  useAppUpdateState: () => ({
    appUpdateState: {
      available: Boolean(mocks.updateInfo),
      checking: false,
      downloaded: false,
      downloading: false,
      downloadProgress: 0,
      info: mocks.updateInfo
    },
    updateAppUpdateState: mocks.updateAppUpdateState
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

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18nextModule>()),
  useTranslation: () => ({
    i18n,
    t: (key: string) => {
      if (mocks.useRealI18n) return i18n.t(key)
      return key === 'settings.about.repository.title' || key === 'settings.about.contact.title'
        ? enUS[key as keyof typeof enUS]
        : key === 'settings.doctor.entry.title'
          ? 'System diagnostics'
          : key
    }
  })
}))

vi.mock('streamdown', async (importOriginal) => ({
  ...(await importOriginal<typeof StreamdownModule>()),
  Streamdown: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

// Forwards alt so empty-alt decorative logos stay hidden even without the wrapper.
vi.mock('@renderer/components/icons/LogoAvatar', () => ({
  default: ({ logo, alt }: { logo: string; alt?: string }) => <img src={logo} alt={alt} />
}))

import { AboutSettings } from '..'

const REPOSITORY_URL = 'https://github.com/CherryHQ/cherry-studio'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  mocks.updateInfo = null
  mocks.useRealI18n = false
})

async function renderAboutSettings() {
  render(<AboutSettings />)
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('app.get_info'))
}

describe('AboutSettings diagnostics entry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.search = {}
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { isPortable: false, version: '2.0.0' }
      return undefined
    })
  })

  it('keeps diagnostics and developer actions out of the About search index', async () => {
    const { entries } = await import('../about.search')
    expect(entries.filter((entry) => ['diagnostics', 'debug-tools', 'sandbox'].includes(entry.anchorId))).toEqual([])
  })

  it('keeps diagnostics and developer actions out of the About page', async () => {
    await renderAboutSettings()

    expect(screen.queryByText('System diagnostics')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.about.debug.title')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.about.sandbox.title')).not.toBeInTheDocument()
  })

  it('opens an externally requested Doctor panel and consumes only that query', async () => {
    mocks.search = { doctor: 'report', focusId: 'support' }

    await renderAboutSettings()

    await waitFor(() => expect(mocks.showDoctor).toHaveBeenCalledWith({ initialPanel: 'report', settingsLayout: true }))
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/settings/about',
      search: expect.any(Function),
      replace: true
    })

    const updateSearch = mocks.navigate.mock.calls[0][0].search as (
      previous: Record<string, unknown>
    ) => Record<string, unknown>
    expect(updateSearch({ doctor: 'report', focusId: 'support' })).toEqual({ focusId: 'support' })
  })

  it('opens the feedback channel chooser without bypassing it', async () => {
    const user = userEvent.setup()
    await renderAboutSettings()

    expect(screen.queryByText('Contact')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'settings.about.feedback.button' }))

    expect(screen.getByRole('heading', { name: 'settings.about.feedback.dialog.title' })).toBeVisible()
    expect(screen.getByRole('button', { name: /Contact/ })).toBeVisible()
    expect(mocks.showDoctor).not.toHaveBeenCalled()
  })
})

const originalUsePreference = mockUsePreference.getMockImplementation()

function preferenceValue(key: PreferenceKeyType) {
  return MockUsePreferenceUtils.getPreferenceValue(key)
}

function betaChannelButton() {
  return screen.getByRole('radio', { name: /^settings\.general\.test_plan\.beta_version\b/ })
}

function installPreferenceMock(writers: Partial<Record<PreferenceKeyType, (value: unknown) => Promise<void>>>) {
  mockUsePreference.mockImplementation((key: PreferenceKeyType) => {
    const write = writers[key]
    return [
      preferenceValue(key),
      write ??
        (async (value: unknown) => {
          MockUsePreferenceUtils.setPreferenceValue(key, value)
        })
    ]
  })
}

const WINDOW_SOURCE_META_NAME = 'logger-window-source'

function windowSourceMeta(): HTMLMetaElement | null {
  return document.querySelector(`meta[name="${WINDOW_SOURCE_META_NAME}"]`)
}

/** Same `<meta name="logger-window-source">` the main window declares in its HTML. */
function declareMainWindowSource(): { created: boolean; content: string | null } {
  let meta = windowSourceMeta()
  const created = meta === null
  const content = meta?.getAttribute('content') ?? null
  if (!meta) {
    meta = document.createElement('meta')
    meta.setAttribute('name', WINDOW_SOURCE_META_NAME)
    document.head.appendChild(meta)
  }
  meta.setAttribute('content', 'mainWindow')
  return { created, content }
}

function restoreWindowSource(snapshot: { created: boolean; content: string | null }) {
  const meta = windowSourceMeta()
  if (!meta) return
  if (snapshot.created) {
    meta.remove()
    return
  }
  if (snapshot.content === null) meta.removeAttribute('content')
  else meta.setAttribute('content', snapshot.content)
}

describe('AboutSettings channel change', () => {
  let windowSourceSnapshot: { created: boolean; content: string | null } = { created: false, content: null }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.search = {}
    windowSourceSnapshot = declareMainWindowSource()
    MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.enabled', true)
    MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.channel', UpgradeChannel.RC)
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { isPortable: false, version: '2.0.0' }
      return undefined
    })
  })

  afterEach(() => {
    restoreWindowSource(windowSourceSnapshot)
    appUpdateCheckService.endManualUpdateCheck()
    appUpdateCheckService.setUpdateNotice(null)
    MockUsePreferenceUtils.resetMocks()
    if (originalUsePreference) mockUsePreference.mockImplementation(originalUsePreference)
  })

  it('clears the manual download and ignores updater events until the channel write settles', async () => {
    let releaseChannel: () => void = () => undefined
    const channelWrite = new Promise<void>((resolve) => {
      releaseChannel = resolve
    })
    const setChannel = vi.fn(async (value: unknown) => {
      MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.channel', value)
      await channelWrite
    })
    installPreferenceMock({ 'app.dist.test_plan.channel': setChannel })
    const user = userEvent.setup()
    await renderAboutSettings()
    expect(appUpdateCheckService.isActiveUpdateSession()).toBe(true)

    await user.click(betaChannelButton())

    expect(setChannel).toHaveBeenCalledWith(UpgradeChannel.BETA)
    expect(preferenceValue('app.dist.test_plan.channel')).toBe(UpgradeChannel.BETA)
    expect(mocks.updateAppUpdateState).toHaveBeenCalledWith({
      available: false,
      info: null,
      downloaded: false,
      checking: false,
      downloading: false,
      downloadProgress: 0
    })
    expect(appUpdateCheckService.isActiveUpdateSession()).toBe(false)
    expect(appUpdateCheckService.isManualUpdateCheck()).toBe(false)
    expect(appUpdateCheckService.readUpdateNotice()).toBeNull()
    expect(mocks.request).not.toHaveBeenCalledWith('app.updater.check_for_update')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    releaseChannel()
    await waitFor(() => expect(appUpdateCheckService.isActiveUpdateSession()).toBe(true))
    expect(preferenceValue('app.dist.test_plan.channel')).toBe(UpgradeChannel.BETA)
    expect(appUpdateCheckService.readUpdateNotice()).toBeNull()
    expect(mocks.request).not.toHaveBeenCalledWith('app.updater.check_for_update')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('waits for the pending channel write before a manual check', async () => {
    let releaseChannel: () => void = () => undefined
    const channelWrite = new Promise<void>((resolve) => {
      releaseChannel = resolve
    })
    const setChannel = vi.fn(async (value: unknown) => {
      MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.channel', value)
      await channelWrite
    })
    installPreferenceMock({ 'app.dist.test_plan.channel': setChannel })
    const user = userEvent.setup()
    await renderAboutSettings()

    await user.click(betaChannelButton())
    await user.click(screen.getByRole('button', { name: 'settings.about.checkUpdate.label' }))
    await Promise.resolve()

    expect(appUpdateCheckService.isActiveUpdateSession()).toBe(false)
    expect(mocks.request).not.toHaveBeenCalledWith('app.updater.check_for_update')
    expect(mocks.request).not.toHaveBeenCalledWith('app.updater.present_check')
    expect(mocks.updateAppUpdateState).toHaveBeenCalledWith({
      available: false,
      info: null,
      downloaded: false,
      checking: false,
      downloading: false,
      downloadProgress: 0
    })

    releaseChannel()
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('app.updater.check_for_update'))
    expect(mocks.request.mock.calls.filter(([route]) => route === 'app.updater.check_for_update')).toHaveLength(1)
    expect(mocks.request.mock.calls.filter(([route]) => route === 'app.updater.present_check')).toHaveLength(0)
    expect(appUpdateCheckService.isActiveUpdateSession()).toBe(true)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows the inline update error when a test-plan write is rejected and still resumes', async () => {
    const failure = new Error('sqlite busy preference write')
    let rejectChannel: (error: Error) => void = () => undefined
    const channelWrite = new Promise<void>((_, reject) => {
      rejectChannel = reject
    })
    void channelWrite.catch(() => undefined)
    const setPlan = vi.fn(async (value: unknown) => {
      MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.enabled', value)
    })
    const setChannel = vi.fn(async (value: unknown) => {
      const previous = preferenceValue('app.dist.test_plan.channel')
      MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.channel', value)
      try {
        await channelWrite
      } catch (error) {
        MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.channel', previous)
        throw error
      }
    })
    MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.enabled', false)
    installPreferenceMock({
      'app.dist.test_plan.enabled': setPlan,
      'app.dist.test_plan.channel': setChannel
    })
    const user = userEvent.setup()
    await renderAboutSettings()

    const testPlanSwitch = screen.getAllByRole('switch').find((element) => {
      return !document.getElementById('setting-about-auto-check-update')?.contains(element)
    })
    if (!testPlanSwitch) throw new Error('missing test plan switch')
    await user.click(testPlanSwitch)
    await Promise.resolve()

    expect(appUpdateCheckService.isActiveUpdateSession()).toBe(false)
    expect(setPlan).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mocks.request).not.toHaveBeenCalledWith('app.updater.check_for_update')

    rejectChannel(failure)
    await waitFor(() => expect(appUpdateCheckService.isActiveUpdateSession()).toBe(true))

    expect(screen.getByRole('alert')).toHaveTextContent('settings.about.updateError')
    expect(screen.queryByText(failure.message)).not.toBeInTheDocument()
    expect(preferenceValue('app.dist.test_plan.enabled')).toBe(true)
    expect(preferenceValue('app.dist.test_plan.channel')).toBe(UpgradeChannel.RC)
    expect(setPlan).toHaveBeenCalledTimes(1)
    expect(setChannel).toHaveBeenCalledTimes(1)
    expect(mocks.request).not.toHaveBeenCalledWith('app.updater.check_for_update')
    expect(mocks.updateAppUpdateState).toHaveBeenCalledWith({
      available: false,
      info: null,
      downloaded: false,
      checking: false,
      downloading: false,
      downloadProgress: 0
    })
  })
})

describe('AboutSettings repository controls accessibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.search = {}
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { isPortable: false, version: '2.0.0' }
      return undefined
    })
  })

  it('names the app logo by its repository destination and hides decorative media', async () => {
    const user = userEvent.setup()
    await renderAboutSettings()

    const repositoryButton = screen.getByRole('button', { name: 'settings.about.repository' })
    expect(screen.queryByRole('button', { name: 'Cherry Studio' })).not.toBeInTheDocument()
    expect(within(repositoryButton).queryByRole('img')).not.toBeInTheDocument()

    await user.click(repositoryButton)
    expect(mocks.request).toHaveBeenCalledWith('system.shell.open_external_website', REPOSITORY_URL)
  })
})

describe('AboutSettings update settings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.search = {}
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { isPortable: false, version: '2.0.0' }
      return undefined
    })
    MockUsePreferenceUtils.resetMocks()
  })

  afterEach(() => MockUsePreferenceUtils.resetMocks())

  it('puts update notes in a named, keyboard-focusable scroll region', async () => {
    vi.stubGlobal('__APP_RELEASE_VERSION__', '2.0.0')
    mocks.updateInfo = {
      version: '99.0.0-beta.1',
      files: [],
      path: 'cherry-studio.zip',
      sha512: '',
      releaseDate: '2026-12-01T00:00:00.000Z',
      releaseNotes: 'Example update notes'
    }
    await renderAboutSettings()

    const notes = screen.getByRole('region', { name: 'settings.about.updateNotes' })
    expect(within(notes).getByText('Example update notes')).toBeVisible()
    expect(notes).toHaveAttribute('tabindex', '0')
  })

  it('hides the update channel while the test plan is off and restores the saved selection', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.enabled', false)
    MockUsePreferenceUtils.setPreferenceValue('app.dist.test_plan.channel', UpgradeChannel.BETA)
    const user = userEvent.setup()
    const { rerender } = render(<AboutSettings />)
    await screen.findByText('v2.0.0')

    const plan = screen.getByRole('switch', { name: 'settings.general.test_plan.title' })
    const channel = () => screen.queryByRole('radiogroup', { name: 'settings.about.updateChannel' })
    const beta = () => screen.getByRole('radio', { name: 'settings.general.test_plan.beta_version' })
    expect(channel()).not.toBeInTheDocument()

    await user.click(plan)
    rerender(<AboutSettings />)
    expect(channel()).toBeVisible()
    expect(beta()).toBeChecked()

    await user.click(plan)
    rerender(<AboutSettings />)
    expect(channel()).not.toBeInTheDocument()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.dist.test_plan.channel')).toBe(UpgradeChannel.BETA)

    await user.click(plan)
    rerender(<AboutSettings />)
    expect(beta()).toBeEnabled()
    expect(beta()).toBeChecked()
  })
})

describe('AboutSettings repository entry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.search = {}
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { isPortable: false, version: '2.0.0' }
      return undefined
    })
  })

  it('opens the project repository from the list entry', async () => {
    const user = userEvent.setup()
    await renderAboutSettings()

    expect(screen.getByText('Open-source project')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Open-source project' }))

    expect(mocks.request).toHaveBeenCalledWith('system.shell.open_external_website', REPOSITORY_URL)
  })

  it('uses the same Japanese Enterprise name for the adjacent edition links', async () => {
    const previousLanguage = i18n.language
    try {
      await i18n.changeLanguage('ja-JP')
      mocks.useRealI18n = true
      const user = userEvent.setup()
      await renderAboutSettings()

      const enterprise = screen.getByRole('button', { name: 'エンタープライズ' })
      expect(enterprise).toBeVisible()
      const buttons = screen.getAllByRole('button')
      const comparison = buttons[buttons.indexOf(enterprise) + 1]
      expect(comparison).toBeVisible()
      expect(comparison).toHaveTextContent('エンタープライズ')
      expect(comparison).not.toHaveTextContent(/\bEnterprise\b/i)

      await user.click(comparison)
      expect(mocks.request).toHaveBeenLastCalledWith(
        'system.shell.open_external_website',
        'https://cherryai.com/docs/en/contact-us/editions-comparison/'
      )
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it.each([
    [
      'zh-CN',
      'https://cherryai.com.cn',
      'https://enterprise.cherry-ai.com',
      'https://cherryai.com.cn/docs/zh-cn/contact-us/editions-comparison/'
    ],
    [
      'zh-TW',
      'https://cherryai.com.cn',
      'https://enterprise.cherry-ai.com',
      'https://cherryai.com.cn/docs/zh-cn/contact-us/editions-comparison/'
    ],
    [
      'en-US',
      'https://cherryai.com',
      'https://enterprise.cherryai.com/',
      'https://cherryai.com/docs/en/contact-us/editions-comparison/'
    ],
    [
      'ja-JP',
      'https://cherryai.com',
      'https://enterprise.cherryai.com/',
      'https://cherryai.com/docs/en/contact-us/editions-comparison/'
    ]
  ])(
    'opens the language-specific official and enterprise websites for %s',
    async (language, officialUrl, enterpriseUrl, comparisonUrl) => {
      const previousLanguage = i18n.language
      await i18n.changeLanguage(language)
      try {
        const user = userEvent.setup()
        await renderAboutSettings()

        await user.click(screen.getByRole('button', { name: 'settings.about.website.title' }))
        expect(mocks.request).toHaveBeenLastCalledWith('system.shell.open_external_website', officialUrl)
        await user.click(screen.getByRole('button', { name: 'settings.about.enterprise.title' }))
        expect(mocks.request).toHaveBeenLastCalledWith('system.shell.open_external_website', enterpriseUrl)
        await user.click(screen.getByRole('button', { name: 'settings.about.editions.title' }))
        expect(mocks.request).toHaveBeenLastCalledWith('system.shell.open_external_website', comparisonUrl)
      } finally {
        await i18n.changeLanguage(previousLanguage)
      }
    }
  )
})
