import type { TFunction } from 'i18next'

import { IpcError } from '@shared/ipc/errors/IpcError'
import { pluginErrorCodes } from '@shared/ipc/errors/plugin'

export function getPluginInstallErrorMessage(error: unknown, t: TFunction): string {
  if (error instanceof IpcError) {
    switch (error.code) {
      case pluginErrorCodes.INVALID_SOURCE_URL:
        return t('extensions.install.error.invalid_url')
      case pluginErrorCodes.SOURCE_NOT_ACCESSIBLE:
        return t('extensions.install.error.source_not_accessible')
      case pluginErrorCodes.SOURCE_FETCH_FAILED:
        return t('extensions.install.error.source_fetch_failed')
    }
  }
  return error instanceof Error ? error.message : t('settings.plugins.installPreviewFailed')
}
