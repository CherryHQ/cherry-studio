import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'

const logger = loggerService.withContext('LiveInterpreterSettings')

const ROUTES = {
  microphone: 'ai.interpretation.microphone.open_settings',
  system: 'ai.interpretation.system_sound.open_settings'
} as const

/** Leads to the page of the operating system where people allow the microphone or the computer's sound. */
export function SystemSettingsButton({ source }: { readonly source: keyof typeof ROUTES }) {
  const { t } = useTranslation()
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => {
        ipcApi
          .request(ROUTES[source])
          .catch((error: unknown) => logger.error('Failed to open the system settings', error as Error, { source }))
      }}>
      {t('interpretation.caption.action.open_microphone_settings')}
    </Button>
  )
}
