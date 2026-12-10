import { t } from '@main/i18n'
import type { channelErrorCodes } from '@shared/ipc/errors/channel'
import { redactLiteral, redactSecretText } from '@shared/utils/redaction'

type MatrixErrorCode = Exclude<keyof typeof channelErrorCodes, 'CHANNEL_NOT_FOUND'>

function messageFor(code: MatrixErrorCode, certificateError: boolean): string {
  switch (code) {
    case 'CHANNEL_CONFIG_INVALID':
      return t('common.matrix_error_config_invalid')
    case 'MATRIX_INVALID_HOMESERVER_URL':
      return t('common.matrix_error_invalid_homeserver_url')
    case 'MATRIX_HOMESERVER_UNREACHABLE':
      return certificateError ? t('common.matrix_error_certificate') : t('common.matrix_error_homeserver_unreachable')
    case 'MATRIX_UNSUPPORTED_HOMESERVER':
      return t('common.matrix_error_unsupported_homeserver')
    case 'MATRIX_PASSWORD_LOGIN_UNSUPPORTED':
      return t('common.matrix_error_password_login_unsupported')
    case 'MATRIX_DEVICE_ID_MISSING':
      return t('common.matrix_error_device_id_missing')
    case 'MATRIX_SHARED_DEVICE_SESSION':
      return t('common.matrix_error_shared_device_session')
    case 'MATRIX_AUTH_FAILED':
      return t('common.matrix_error_auth_failed')
    case 'MATRIX_SECURE_STORAGE_UNAVAILABLE':
      return t('common.matrix_error_secure_storage_unavailable')
    case 'MATRIX_ROOM_PERMISSION_DENIED':
      return t('common.matrix_error_room_permission_denied')
    case 'MATRIX_ROOM_ENCRYPTED':
      return t('common.matrix_error_room_encrypted')
    case 'MATRIX_ROOM_OPERATION_FAILED':
      return t('common.matrix_error_room_operation_failed')
    case 'MATRIX_RATE_LIMITED':
      return t('common.matrix_error_rate_limited')
  }
}

export class MatrixClientError extends Error {
  constructor(
    readonly code: MatrixErrorCode,
    readonly retry = false,
    readonly retryAfterMs?: number,
    certificateError = false
  ) {
    super(messageFor(code, certificateError))
    this.name = 'MatrixClientError'
  }
}

export function matrixNetworkError(error: unknown, secrets: (string | undefined)[]): MatrixClientError {
  const detail = redactSecretText(
    secrets.reduce<string>((message, secret) => redactLiteral(message, secret), String(error))
  )
  const certificateError = /ERR_(CERT|SSL)_|certificate/i.test(detail)
  return new MatrixClientError('MATRIX_HOMESERVER_UNREACHABLE', !certificateError, undefined, certificateError)
}

export function matrixResponseError(
  status: number,
  errcode: unknown,
  fallback: MatrixErrorCode,
  retryAfter: string | null,
  retryAfterMs: unknown
): MatrixClientError {
  if (status === 401 || errcode === 'M_UNKNOWN_TOKEN' || errcode === 'M_USER_DEACTIVATED') {
    return new MatrixClientError('MATRIX_AUTH_FAILED')
  }
  if (status === 429) {
    const header = retryAfter?.trim() ?? ''
    const headerDelay = /^\d+$/.test(header)
      ? Number(header) * 1000
      : /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(header)
        ? Date.parse(header) - Date.now()
        : NaN
    const delay = Number.isFinite(headerDelay)
      ? headerDelay
      : typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)
        ? retryAfterMs
        : undefined
    return new MatrixClientError('MATRIX_RATE_LIMITED', true, delay === undefined ? undefined : Math.max(0, delay))
  }
  if (status >= 500) return new MatrixClientError('MATRIX_HOMESERVER_UNREACHABLE', true)
  return new MatrixClientError(fallback)
}
