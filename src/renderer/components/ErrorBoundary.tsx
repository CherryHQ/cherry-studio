import type { ComponentType, ErrorInfo, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { FallbackProps } from '@cherrystudio/ui'
import { Button, ErrorBoundary, ErrorFallback } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorFallbackCopyButton } from '@renderer/components/ErrorFallbackDetails'
import { ipcApi } from '@renderer/ipc'

const logger = loggerService.withContext('ErrorBoundary')
const DefaultFallback: ComponentType<FallbackProps> = (props: FallbackProps): ReactNode => {
  const { t } = useTranslation()
  const { error } = props
  const debug = async () => {
    await ipcApi.request('system.toggle_dev_tools')
  }
  const reload = async () => {
    await ipcApi.request('window.main.reload')
  }
  return (
    <ErrorFallback
      error={error}
      message={t('error.boundary.default.message')}
      detailsLabel={t('error.boundary.details')}
      actions={
        <>
          <Button size="sm" onClick={reload}>
            {t('error.boundary.default.reload')}
          </Button>
          <ErrorFallbackCopyButton error={error} />
          <Button variant="outline" size="sm" onClick={debug}>
            {t('error.boundary.default.devtools')}
          </Button>
        </>
      }
    />
  )
}

const ErrorBoundaryCustomized = ({
  children,
  fallbackComponent,
  onError
}: {
  children: ReactNode
  fallbackComponent?: ComponentType<FallbackProps>
  onError?: (error: Error, info: ErrorInfo) => void
}) => {
  const handleError = (error: Error, info: ErrorInfo) => {
    logger.error('Caught a render error', error, {
      componentStack: info.componentStack,
      operation: 'react.render',
      failure: { source: 'application', kind: 'defect', reason: 'render_failed', outcome: 'failed' }
    })
    onError?.(error, info)
  }
  return (
    <ErrorBoundary FallbackComponent={fallbackComponent ?? DefaultFallback} onError={handleError}>
      {children}
    </ErrorBoundary>
  )
}

export { ErrorBoundaryCustomized as ErrorBoundary }
