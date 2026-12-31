import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'

const logger = loggerService.withContext('LiveInterpreterSettings')

/** Leads to the page of the operating system where people allow the microphone. */
export function MicrophoneSettingsButton() {
  const { t } = useTranslation()
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => {
        ipcApi
          .request('ai.interpretation.microphone.open_settings')
          .catch((error: unknown) => logger.error('Failed to open the microphone settings', error as Error))
      }}>
      {t('interpretation.caption.action.open_microphone_settings')}
    </Button>
  )
}
