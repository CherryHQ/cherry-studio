import { useEffect } from 'react'

import { AppErrorRuntime } from '@renderer/components/AppErrorRuntime'
import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { CommandContextKeyProvider, CommandProvider } from '@renderer/components/command'
import { ConversationNotificationRuntime } from '@renderer/components/ConversationNotificationRuntime'
import { DataApiSwrProvider } from '@renderer/components/DataApiSwrProvider'
import { DictationShortcutHost } from '@renderer/components/DictationShortcutHost'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { FileEditSessionProvider } from '@renderer/components/FileEditSessionProvider'
import { TabsProvider } from '@renderer/components/layout/TabsProvider'
import { McpInteractionHost } from '@renderer/components/McpInteractionHost'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { PopupHost } from '@renderer/components/PopupHost'
import { WorkspaceCreationTaskDock } from '@renderer/components/resourceCatalog/WorkspaceCreationTaskDock'
import { ThemeProvider } from '@renderer/components/ThemeProvider'
import ToastHost from '@renderer/components/ToastHost'
import { VoicePlaybackHost } from '@renderer/components/VoicePlaybackHost'
import { WindowFatalFallback } from '@renderer/components/WindowFatalFallback'
import { useAutoReadPreferenceSync } from '@renderer/hooks/useAutoReadPreferenceSync'
import { useWindowRuntime } from '@renderer/hooks/useWindowRuntime'
import { useWorkspaceEnvironmentCleanupNotification } from '@renderer/hooks/useWorkspaceEnvironmentCleanupNotification'
import { registerImageModeChooser } from '@renderer/services/imageExportModeChooser'
import { SubWindowAppShell } from '@renderer/windows/subWindow/SubWindowAppShell'
import { WindowFileEditRecovery } from '@renderer/windows/WindowFileEditRecovery'

// Headless behavior leaf inside the providers: the shared window runtime (same route
// tree as main, so it needs the same window-level side effects). It renders nothing;
// the popup/toast hosts are explicit siblings in the App JSX below. The subWindow has
// none of the main-only concerns (boot spinner/timer, update/storage notification).
function SubWindowRuntime(): null {
  useWindowRuntime()
  useAutoReadPreferenceSync()
  useWorkspaceEnvironmentCleanupNotification()

  // Same route tree as main, so topic/message exports run here too — register the
  // image-mode popup behind the services seam like MainApp does.
  useEffect(() => {
    registerImageModeChooser((imageCount) =>
      import('@renderer/components/MarkdownImageExportPopup').then((m) => m.default.show({ imageCount }))
    )
  }, [])

  return null
}

function SubWindowApp(): React.ReactElement {
  return (
    // The boundary must stay the ANCESTOR of every provider so a provider throwing
    // during render falls back instead of white-screening.
    <ErrorBoundary fallbackComponent={WindowFatalFallback}>
      <DataApiSwrProvider>
        <ThemeProvider>
          <CodeStyleProvider>
            <FileEditSessionProvider>
              <CommandContextKeyProvider>
                <CherryPluginUiHostProvider>
                  <CommandProvider>
                    <TabsProvider initialDefaultTab={null} includePinnedTabs={false}>
                      <SubWindowAppShell />
                      <SubWindowRuntime />
                      <ConversationNotificationRuntime />
                      <McpInteractionHost />
                      <AppErrorRuntime mode="local" />
                      <PopupHost />
                      <ToastHost />
                      <WorkspaceCreationTaskDock />
                      <WindowFileEditRecovery />
                      <DictationShortcutHost />
                      <VoicePlaybackHost />
                    </TabsProvider>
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

export default SubWindowApp
