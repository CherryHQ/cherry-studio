import { lazy, Suspense, useEffect, useLayoutEffect, useMemo } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import AppLogo from '@renderer/assets/images/logo.png'
import {
  CORE_SIDEBAR_SHORTCUT_PROVIDERS,
  SidebarShortcutRegistry,
  SidebarShortcutRegistryProvider
} from '@renderer/components/app/sidebarShortcuts'
import { AppErrorRuntime } from '@renderer/components/AppErrorRuntime'
import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { CommandContextKeyProvider, CommandProvider } from '@renderer/components/command'
import { ConversationNotificationRuntime } from '@renderer/components/ConversationNotificationRuntime'
import { DataApiSwrProvider } from '@renderer/components/DataApiSwrProvider'
import { DictationShortcutHost } from '@renderer/components/DictationShortcutHost'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { FileEditSessionProvider } from '@renderer/components/FileEditSessionProvider'
import { TabsProvider } from '@renderer/components/layout/TabsProvider'
import { MandatoryGateProvider } from '@renderer/components/MandatoryGateProvider'
import { McpInteractionHost } from '@renderer/components/McpInteractionHost'
import { OnboardingGuideHost } from '@renderer/components/onboarding'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { PopupHost } from '@renderer/components/PopupHost'
import { QuitConfirmationHost } from '@renderer/components/QuitConfirmationHost'
import { WorkspaceCreationTaskDock } from '@renderer/components/resourceCatalog/WorkspaceCreationTaskDock'
import { ThemeProvider } from '@renderer/components/ThemeProvider'
import ToastHost from '@renderer/components/ToastHost'
import { VoicePlaybackHost } from '@renderer/components/VoicePlaybackHost'
import { WindowFatalFallback } from '@renderer/components/WindowFatalFallback'
import { useMainWindowNavigation } from '@renderer/hooks/tab'
import { useAutoReadPreferenceSync } from '@renderer/hooks/useAutoReadPreferenceSync'
import { useForegroundAnalytics } from '@renderer/hooks/useForegroundAnalytics'
import { useIsPrivacyUpdateRequired } from '@renderer/hooks/useIsPrivacyUpdateRequired'
import { useStorageMonitorNotification } from '@renderer/hooks/useStorageMonitorNotification'
import { useWindowRuntime } from '@renderer/hooks/useWindowRuntime'
import { ipcApi } from '@renderer/ipc'
import { registerImageModeChooser } from '@renderer/services/imageExportModeChooser'
import { getSidebarDefaultLandingUrl } from '@renderer/utils/sidebar'
import { WindowFileEditRecovery } from '@renderer/windows/WindowFileEditRecovery'
import type { Tab } from '@shared/data/cache/cacheValueTypes'

import { useAppUpdateHandler } from './hooks/useAppUpdateHandler'
import { useAutoBackupEvents } from './hooks/useAutoBackupEvents'
import { useCherryCloudSubscriptionReminder } from './hooks/useCherryCloudSubscriptionReminder'
import { useTopicNamingErrorNotification } from './hooks/useTopicNamingErrorNotification'
import { MainWindowShell } from './MainWindowShell'
import { MAIN_WINDOW_ONBOARDING_GUIDES } from './onboarding/guides'
import { PrivacyPolicyUpdateGate } from './privacy/PrivacyPolicyUpdateGate'

const logger = loggerService.withContext('MainApp')
const OnboardingPage = lazy(() => import('./onboarding/OnboardingPage'))

function MainContentReady(): null {
  useForegroundAnalytics()
  useLayoutEffect(() => {
    const logo = document.getElementById('spinner')
    if (logo) {
      logo.remove()
      // oxlint-disable-next-line syntax/no-restricted-syntax -- Paired with the startup timer in index.html.
      console.timeEnd('init')
    }
    void ipcApi.request('window.main.report_startup_state', 'mounted')
    // Let Chromium paint the committed screen before revealing the native window.
    // `painted` stays tied to frame callbacks: an explicit tray restore that
    // arrives before `painted` is reported is handled by the main-process
    // explicit-restore path (mounted + timeout) instead of a renderer fallback,
    // so the upgrade panel keeps focus until genuine presentation (see #26960).
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => void ipcApi.request('window.main.report_startup_state', 'painted'))
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  return null
}

function MainWindowFatalFallback(props: React.ComponentProps<typeof WindowFatalFallback>) {
  return (
    <>
      <WindowFatalFallback {...props} />
      <MainContentReady />
    </>
  )
}

function BootFallback(): React.ReactElement {
  return (
    <div className="fixed inset-0 flex items-center justify-center">
      <img src={AppLogo} alt="" className="w-25 rounded-full" />
    </div>
  )
}
// Behavior leaf inside the providers: the shared window runtime plus the main-only
// concerns, then the popup/toast hosts. It sits inside the providers but outside every
// TabRouter/<Activity>, so these window-scoped subscriptions and DOM sync are never
// torn down when a background tab hides.
//
// useAppUpdateHandler / useAutoBackupEvents / useStorageMonitorNotification / useTopicNamingErrorNotification are
// intentionally main-only (update events only reach the main window; the storage warning and
// topic-naming-failed toast must not duplicate across windows) and intentionally React hooks:
// they depend on React-visible
// cache/toast state and manage their own effect cleanup, and the renderer has no
// service lifecycle container, so a service would only add manual start/stop.
//
// Headless: it runs hooks and renders nothing. The popup/toast hosts are explicit
// siblings in the App JSX below, so a window's host composition is visible there.
function MainWindowRuntime(): null {
  useWindowRuntime()
  useAutoReadPreferenceSync()
  useMainWindowNavigation()

  // Register the real (component-layer) image-mode popup behind the services seam.
  // subWindow registers the same effect (SubWindowApp) — detached tabs render the
  // same route tree and can export too; other windows never reach these exports.
  useEffect(() => {
    registerImageModeChooser((imageCount) =>
      import('@renderer/components/MarkdownImageExportPopup').then((m) => m.default.show({ imageCount }))
    )
  }, [])

  useAppUpdateHandler()
  useAutoBackupEvents()
  useStorageMonitorNotification()
  useTopicNamingErrorNotification()
  useCherryCloudSubscriptionReminder()

  return null
}

export function MainWindowContent(): React.ReactElement {
  const [providerSetupStatus] = usePreference('app.onboarding.provider_setup.status')
  const [sidebarShortcuts] = usePreference('ui.sidebar_shortcut')
  const [defaultPaintingProvider] = usePreference('feature.paintings.default_provider')
  const sidebarShortcutRegistry = useMemo(() => new SidebarShortcutRegistry(CORE_SIDEBAR_SHORTCUT_PROVIDERS), [])
  const privacyUpdateRequired = useIsPrivacyUpdateRequired()
  // Onboarding collects privacy consent itself, so the gate only owns the window afterwards.
  const privacyGateOpen = providerSetupStatus !== 'pending' && privacyUpdateRequired

  const initialDefaultTab = useMemo<Tab>(
    () => ({
      id: 'home',
      type: 'route',
      url: getSidebarDefaultLandingUrl(sidebarShortcuts, defaultPaintingProvider) || '/app/launchpad',
      title: '',
      lastAccessTime: Date.now(),
      isDormant: false
    }),
    [defaultPaintingProvider, sidebarShortcuts]
  )

  return (
    <TabsProvider initialDefaultTab={initialDefaultTab}>
      <SidebarShortcutRegistryProvider registry={sidebarShortcutRegistry}>
        <MandatoryGateProvider open={privacyGateOpen}>
          {providerSetupStatus === 'pending' ? (
            <Suspense fallback={<BootFallback />}>
              <OnboardingPage />
              <MainContentReady />
            </Suspense>
          ) : (
            <>
              <McpInteractionHost>
                <MainWindowShell />
              </McpInteractionHost>
              <MainContentReady />
            </>
          )}
          <MainWindowRuntime />
          <ConversationNotificationRuntime />
          <AppErrorRuntime mode="main" />
          <PopupHost />
          <ToastHost />
          <WorkspaceCreationTaskDock />
          <WindowFileEditRecovery />
          <DictationShortcutHost />
          <VoicePlaybackHost />
          {providerSetupStatus === 'pending' ? null : <PrivacyPolicyUpdateGate />}
          <QuitConfirmationHost />
          {providerSetupStatus === 'pending' ? null : <OnboardingGuideHost guides={MAIN_WINDOW_ONBOARDING_GUIDES} />}
        </MandatoryGateProvider>
      </SidebarShortcutRegistryProvider>
    </TabsProvider>
  )
}

function MainApp(): React.ReactElement {
  logger.info('MainApp initialized')

  return (
    // The boundary must stay the ANCESTOR of every provider so a provider throwing
    // during render (e.g. reading preferences) falls back instead of white-screening.
    <ErrorBoundary fallbackComponent={MainWindowFatalFallback}>
      <DataApiSwrProvider>
        <ThemeProvider>
          <CodeStyleProvider>
            <FileEditSessionProvider>
              <CommandContextKeyProvider>
                <CherryPluginUiHostProvider>
                  <CommandProvider>
                    <MainWindowContent />
                  </CommandProvider>
                </CherryPluginUiHostProvider>
              </CommandContextKeyProvider>
            </FileEditSessionProvider>
          </CodeStyleProvider>
        </ThemeProvider>
      </DataApiSwrProvider>
    </ErrorBoundary>
  )
}

export default MainApp
