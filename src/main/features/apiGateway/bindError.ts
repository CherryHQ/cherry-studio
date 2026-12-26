import { t } from '@main/i18n'

export function isGatewayBindPermissionError(error: unknown): error is NodeJS.ErrnoException {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'EACCES' &&
    'syscall' in error &&
    error.syscall === 'listen'
  )
}

/**
 * An occupied TCP port. Only the public listener takes a configured port; the internal
 * gateway binds port 0, where this failure means a different problem than a user-chosen
 * port collision.
 */
function isGatewayAddressInUseError(error: unknown): error is NodeJS.ErrnoException {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'EADDRINUSE' &&
    'syscall' in error &&
    error.syscall === 'listen'
  )
}

/**
 * Node reports the endpoint it tried to bind on the error itself. A stale or partial error
 * falls back to the requested endpoint so the diagnostic always names one port.
 */
function failedEndpoint(
  error: NodeJS.ErrnoException,
  endpoint: { host: string; port: number }
): { address: string; port: number } {
  const bindError = error as NodeJS.ErrnoException & { address?: string; port?: number }
  return {
    address: typeof bindError.address === 'string' ? bindError.address : endpoint.host,
    port: typeof bindError.port === 'number' ? bindError.port : endpoint.port
  }
}

export function mapGatewayBindError(
  error: unknown,
  endpoint: { host: string; port: number },
  listener: 'public' | 'internal'
): unknown {
  if (isGatewayBindPermissionError(error)) {
    const { address, port } = failedEndpoint(error, endpoint)
    const message =
      listener === 'public'
        ? t('api_gateway.errors.public_bind_permission_denied', { address, port })
        : t('api_gateway.errors.internal_bind_permission_denied', { address, port })
    return new Error(message, { cause: error })
  }
  if (listener === 'public' && isGatewayAddressInUseError(error)) {
    const { address, port } = failedEndpoint(error, endpoint)
    return new Error(t('api_gateway.errors.public_bind_address_in_use', { address, port }), { cause: error })
  }
  return error
}
