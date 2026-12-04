import type { FallbackProps } from '@cherrystudio/ui'
import { Alert, Button } from '@cherrystudio/ui'
import { ErrorFallbackCopyButton, ErrorFallbackDetails } from '@renderer/components/ErrorFallbackDetails'
import { useMainWindowContentReady } from '@renderer/hooks/useMainWindowContentReady'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'

/**
 * Fallback for the top-level ErrorBoundary that wraps each window's provider stack.
 *
 * It renders after a provider crashed, so no React context exists here: translations
 * must go through the global i18n singleton (never `useTranslation`), and styling can
 * only rely on the unconditional `:root` token defaults — the fallback stays in the
 * light palette because ThemeProvider never got to apply the `dark` class.
 */
export const WindowFatalFallback = ({ error }: FallbackProps) => {
  useMainWindowContentReady()

  return (
    <div className="flex h-screen w-screen flex-col items-center justify-center gap-4 p-4">
      <Alert
        type="error"
        message={i18n.t('error.boundary.default.message')}
        description={<ErrorFallbackDetails error={error} />}
        className="max-w-xl"
      />
      <div className="flex items-center gap-2">
        <ErrorFallbackCopyButton error={error} />
        <Button size="sm" onClick={() => void ipcApi.request('system.toggle_dev_tools')}>
          {i18n.t('error.boundary.default.devtools')}
        </Button>
        <Button size="sm" onClick={() => void ipcApi.request('window.main.reload')}>
          {i18n.t('error.boundary.default.reload')}
        </Button>
      </div>
    </div>
  )
}
