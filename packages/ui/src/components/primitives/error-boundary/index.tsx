import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import type {
  ErrorBoundaryProps as ReactErrorBoundaryProps,
  ErrorBoundaryPropsWithComponent,
  FallbackProps
} from 'react-error-boundary'
import { ErrorBoundary as ReactErrorBoundary } from 'react-error-boundary'

import { formatErrorDetails } from '../../../utils/error-details'
import { Alert } from '../alert'

interface ErrorDetailsProps {
  error: unknown
  label?: ReactNode
}

const ErrorDetails = ({ error, label = 'Details' }: ErrorDetailsProps) => (
  <details className="group min-w-0 text-muted-foreground">
    <summary className="flex cursor-pointer list-none items-center gap-1 rounded-md py-1 text-xs outline-none focus-visible:bg-accent [&::-webkit-details-marker]:hidden">
      <ChevronRight className="size-3 shrink-0 group-open:rotate-90" />
      {label}
    </summary>
    <pre className="mt-2 max-h-48 overflow-auto font-mono text-xs leading-5 [overflow-wrap:anywhere] whitespace-pre-wrap select-text">
      {formatErrorDetails(error)}
    </pre>
  </details>
)

interface ErrorFallbackProps {
  error: unknown
  message?: ReactNode
  detailsLabel?: ReactNode
  actions?: ReactNode
}

const ErrorFallback = ({ error, message = 'An error occurred', detailsLabel, actions }: ErrorFallbackProps) => (
  <div className="flex w-full min-w-0 justify-center overflow-auto p-3">
    <Alert className="max-w-xl min-w-0 bg-background-subtle text-foreground shadow-none" showIcon type="error">
      <div className="min-w-0 space-y-3">
        <p className="font-medium">{message}</p>
        <ErrorDetails error={error} label={detailsLabel} />
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </Alert>
  </div>
)

type ErrorBoundaryProps = ReactErrorBoundaryProps | Omit<ErrorBoundaryPropsWithComponent, 'FallbackComponent'>

/** `react-error-boundary`'s boundary that renders {@link ErrorFallback} when no fallback prop is given. */
const ErrorBoundary = (props: ErrorBoundaryProps) => {
  const { fallback, fallbackRender, FallbackComponent } = props as Partial<ReactErrorBoundaryProps>
  if (fallback !== undefined || fallbackRender || FallbackComponent) {
    return <ReactErrorBoundary {...(props as ReactErrorBoundaryProps)} />
  }
  return (
    <ReactErrorBoundary
      {...(props as Omit<ErrorBoundaryPropsWithComponent, 'FallbackComponent'>)}
      FallbackComponent={ErrorFallback}
    />
  )
}

export { ErrorBoundary, ErrorDetails, ErrorFallback }
export type { ErrorBoundaryProps, ErrorDetailsProps, ErrorFallbackProps, FallbackProps }
