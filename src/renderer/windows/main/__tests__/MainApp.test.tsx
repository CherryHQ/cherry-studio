import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'

const onboardingModule = vi.hoisted(() => ({ evaluations: 0 }))

vi.mock('../onboarding/OnboardingPage', () => {
  onboardingModule.evaluations += 1
  return { default: () => <div data-testid="onboarding-page">onboarding</div> }
})

vi.mock('../privacy/PrivacyPolicyUpdateGate', () => ({
  PrivacyPolicyUpdateGate: () => <div data-testid="privacy-policy-gate">privacy-policy-gate</div>
}))

const tabsProviderMock = vi.hoisted(() => ({ lastInitialDefaultTab: null as unknown }))
const onboardingGuideHostMock = vi.hoisted(() => ({ lastGuides: null as unknown }))

vi.mock('@renderer/components/onboarding', () => ({
  OnboardingGuideHost: ({ guides }: { guides: unknown }) => {
    onboardingGuideHostMock.lastGuides = guides
    return <div data-testid="onboarding-guide-host">onboarding-guide-host</div>
  }
}))

vi.mock('@renderer/components/layout/TabsProvider', () => ({
  TabsProvider: ({ children, initialDefaultTab }: { children: ReactNode; initialDefaultTab?: unknown }) => {
    tabsProviderMock.lastInitialDefaultTab = initialDefaultTab
    return <div data-testid="tabs-provider">{children}</div>
  }
}))

vi.mock('../MainWindowShell', () => ({
  MainWindowShell: () => <div data-testid="main-window-shell">main-window-shell</div>
}))

vi.mock('@renderer/hooks/useWindowRuntime', () => ({ useWindowRuntime: () => {} }))
vi.mock('@renderer/hooks/tab', () => ({ useMainWindowNavigation: () => {} }))
vi.mock('@renderer/hooks/useStorageMonitorNotification', () => ({ useStorageMonitorNotification: () => {} }))
vi.mock('@renderer/components/ConversationNotificationRuntime', () => ({
  ConversationNotificationRuntime: () => null
}))
vi.mock('../hooks/useAutoBackupEvents', () => ({ useAutoBackupEvents: () => {} }))
vi.mock('../hooks/useTopicNamingErrorNotification', () => ({ useTopicNamingErrorNotification: () => {} }))
vi.mock('../hooks/useAppUpdateHandler', () => ({ useAppUpdateHandler: () => {} }))
vi.mock('@renderer/components/PopupHost', () => ({ PopupHost: () => null }))
vi.mock('@renderer/components/ToastHost', () => ({ default: () => null }))
// Recovery has its own integration tests; this shell harness intentionally omits its providers.
vi.mock('@renderer/windows/WindowFileEditRecovery', () => ({ WindowFileEditRecovery: () => null }))
vi.mock('@renderer/components/ThemeProvider', () => ({
  ThemeProvider: () => {
    throw new Error('theme provider boom')
  }
}))

import MainApp, { MainWindowContent } from '../MainApp'

beforeEach(() => {
  vi.spyOn(ipcApi, 'request').mockResolvedValue(undefined)
})

afterEach(() => vi.restoreAllMocks())

function appendBootSpinner() {
  const spinner = document.createElement('div')
  spinner.id = 'spinner'
  document.body.appendChild(spinner)
}

function appShortcut(resourceId: string) {
  const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId: 'core.app', resourceId } }
  return { type: 'shortcut' as const, id: createSidebarShortcutId(target), target }
}

describe('MainWindowContent', () => {
  beforeEach(() => {
    onboardingGuideHostMock.lastGuides = null
    MockUsePreferenceUtils.resetMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('does not load onboarding after first-run setup is completed or skipped', () => {
    for (const status of ['completed', 'skipped'] as const) {
      MockUsePreferenceUtils.setPreferenceValue('app.onboarding.provider_setup.status', status)

      const view = render(<MainWindowContent />)

      expect(screen.getByTestId('tabs-provider')).toBeInTheDocument()
      expect(screen.getByTestId('main-window-shell')).toBeInTheDocument()
      expect(screen.queryByTestId('onboarding-page')).not.toBeInTheDocument()
      expect(screen.getByTestId('privacy-policy-gate')).toBeInTheDocument()
      expect(screen.getByTestId('onboarding-guide-host')).toBeInTheDocument()
      expect(onboardingGuideHostMock.lastGuides).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'extensions-nav' }),
          expect.objectContaining({ id: 'agent-project-overview' })
        ])
      )
      expect(onboardingModule.evaluations).toBe(0)
      view.unmount()
    }
  })

  it('loads and renders onboarding before the user completes first-run setup', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.onboarding.provider_setup.status', 'pending')
    appendBootSpinner()

    render(<MainWindowContent />)

    expect(document.getElementById('spinner')).toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalledWith('window.main.report_startup_state', 'mounted')
    expect(await screen.findByTestId('onboarding-page')).toBeInTheDocument()
    expect(ipcApi.request).toHaveBeenCalledWith('window.main.report_startup_state', 'mounted')
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('window.main.report_startup_state', 'painted'))
    expect(onboardingModule.evaluations).toBe(1)
    expect(screen.queryByTestId('main-window-shell')).not.toBeInTheDocument()
    expect(screen.queryByTestId('privacy-policy-gate')).not.toBeInTheDocument()
    expect(screen.queryByTestId('onboarding-guide-host')).not.toBeInTheDocument()
    expect(document.getElementById('spinner')).toBeNull()
  })

  it('presents the first application screen even when the HTML Logo is absent', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.onboarding.provider_setup.status', 'completed')
    render(<MainWindowContent />)

    expect(screen.getByTestId('main-window-shell')).toBeInTheDocument()
    expect(ipcApi.request).toHaveBeenCalledWith('window.main.report_startup_state', 'mounted')
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('window.main.report_startup_state', 'painted'))
  })

  it('passes the first visible sidebar app as the startup landing tab', () => {
    MockUsePreferenceUtils.setPreferenceValue('app.onboarding.provider_setup.status', 'completed')
    MockUsePreferenceUtils.setPreferenceValue('ui.sidebar_shortcut', [appShortcut('agents'), appShortcut('translate')])
    MockUsePreferenceUtils.setPreferenceValue('feature.paintings.default_provider', 'zhipu')

    render(<MainWindowContent />)

    expect(tabsProviderMock.lastInitialDefaultTab).toMatchObject({ url: '/app/agents' })
  })
})

describe('MainApp top-level error boundary', () => {
  it('shows the window fatal fallback instead of a white screen when a provider throws', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    appendBootSpinner()

    render(<MainApp />)

    const alert = screen.getByRole('alert')
    fireEvent.click(within(alert).getByRole('button', { expanded: false }))
    expect(alert).toHaveTextContent('theme provider boom')
    expect(ipcApi.request).toHaveBeenCalledWith('window.main.report_startup_state', 'mounted')
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('window.main.report_startup_state', 'painted'))
    expect(document.getElementById('spinner')).toBeNull()
    consoleError.mockRestore()
  })
})
