import { IpcError } from './IpcError'

export const appUpdateErrorCodes = {
  /** The native updater keeps the failed attempt claimed, so installing again needs an app restart. */
  APP_UPDATE_RESTART_REQUIRED: 'APP_UPDATE_RESTART_REQUIRED'
} as const

export function isAppUpdateRestartRequiredError(error: unknown): error is IpcError {
  return error instanceof IpcError && error.code === appUpdateErrorCodes.APP_UPDATE_RESTART_REQUIRED
}
