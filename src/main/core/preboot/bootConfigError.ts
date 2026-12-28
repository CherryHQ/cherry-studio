import { app, dialog } from 'electron'

import { loggerService } from '@logger'
import { bootConfigService } from '@main/data/bootConfig'

const logger = loggerService.withContext('BootConfigError')

export type BootConfigErrorOutcome = 'continue' | 'relaunch' | 'exit'

/**
 * Show the recovery dialog for a BootConfig load error before any code writes
 * over the original file. Set `allowContinue: false` when the caller must write
 * to BootConfig (e.g. MSIX profile recovery) so the file is never rewritten
 * without explicit user repair or reset.
 */
export async function resolveBootConfigLoadError({
  allowContinue
}: {
  allowContinue: boolean
}): Promise<BootConfigErrorOutcome> {
  const loadError = bootConfigService.getLoadError()
  if (!loadError) return 'continue'

  logger.warn(`Boot config load error: ${loadError.type} - ${loadError.message}`)

  await app.whenReady()

  const isReadError = loadError.type === 'read_error'
  const isValidationError = loadError.type === 'validation_error'
  const isParseError = loadError.type === 'parse_error'

  const message = isReadError
    ? 'The configuration file (boot-config.json) could not be read.'
    : isValidationError
      ? 'The configuration file (boot-config.json) contains invalid values.'
      : 'The configuration file (boot-config.json) contains invalid data.'
  const continueHint = allowContinue
    ? isValidationError
      ? 'The application can continue — valid settings are kept and the invalid entries fall back to defaults — or you can repair the file and restart.'
      : isParseError
        ? 'The application can continue with default settings, or you can reset the file and restart.'
        : 'The application can continue with default settings, or you can restart to try again.'
    : isValidationError
      ? 'Repair the file and restart before saving a new data directory, or exit to inspect the file manually.'
      : isParseError
        ? 'Reset the file and restart before saving a new data directory, or exit to inspect the file manually.'
        : 'Restart to retry reading the configuration file, or exit to inspect it manually.'
  const preserveLabel = allowContinue ? 'Other options preserve' : '"Exit" preserves'
  const fileHint = isValidationError
    ? `"Repair and Restart" rewrites the file, keeping the valid entries and resetting the invalid ones. ${preserveLabel} it for manual inspection at:\n${loadError.filePath}`
    : isParseError
      ? `"Reset and Restart" will delete the corrupted file. ${preserveLabel} it for manual inspection at:\n${loadError.filePath}`
      : `The file will be preserved for manual inspection at:\n${loadError.filePath}`

  const actionButton = isValidationError ? 'Repair and Restart' : isParseError ? 'Reset and Restart' : 'Restart'
  const buttons = allowContinue
    ? [isValidationError ? 'Continue' : 'Continue with Defaults', actionButton, 'Exit']
    : [actionButton, 'Exit']
  const actionIndex = allowContinue ? 1 : 0
  const exitIndex = allowContinue ? 2 : 1

  const result = await dialog.showMessageBox({
    type: 'warning',
    title: isReadError
      ? 'Configuration File Read Error'
      : isValidationError
        ? 'Configuration File Invalid'
        : 'Configuration File Corrupted',
    message,
    detail: `Error: ${loadError.message}\n\n${continueHint}\n\n${fileHint}`,
    buttons,
    defaultId: 0,
    cancelId: exitIndex
  })

  if (result.response === actionIndex) {
    if (isValidationError) {
      bootConfigService.repair()
    } else if (isParseError) {
      bootConfigService.reset()
    }
    const action = isValidationError ? 'repair and restart' : isParseError ? 'reset and restart' : 'restart'
    logger.info(`User chose to ${action} after boot config error`)
    return 'relaunch'
  }

  if (result.response === exitIndex) {
    logger.info('User chose to exit after boot config error')
    return 'exit'
  }

  logger.info('User chose to continue with defaults after boot config error')
  bootConfigService.clearLoadError()
  return 'continue'
}
