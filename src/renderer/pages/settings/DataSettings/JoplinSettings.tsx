import { useRef, type FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, RowFlex, Switch, HelpTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { PreferenceSecretInput } from '@renderer/components/vault/PreferenceSecretInput'
import type { SecretInputHandle } from '@renderer/components/vault/VaultSecretInput'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { formatErrorMessage } from '@renderer/utils/error'
import { preferenceAddress, revealCredential } from '@renderer/utils/vaultCredentials'

import {
  dataSettingsFirstGroupClassName,
  dataSettingsInputClassName,
  dataSettingsFieldActionsClassName
} from './dataSettingsStyles'

const logger = loggerService.withContext('JoplinSettings')

const JoplinSettings: FC = () => {
  const secretRef = useRef<SecretInputHandle>(null)
  const [joplinUrl, setJoplinUrl] = usePreference('data.integration.joplin.url')
  const [joplinExportReasoning, setJoplinExportReasoning] = usePreference('data.integration.joplin.export_reasoning')

  const { t } = useTranslation()
  const { theme } = useTheme()

  const handleJoplinUrlChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setJoplinUrl(e.target.value)
  }

  const handleJoplinUrlBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    let url = e.target.value
    if (url && !url.endsWith('/')) {
      url = `${url}/`
      void setJoplinUrl(url)
    }
  }

  const handleJoplinConnectionCheck = async () => {
    if (!(await secretRef.current?.flush())) return
    const configured = await preferenceService.get('data.integration.joplin.token')
    try {
      if (!configured) {
        toast.error(t('settings.data.joplin.check.empty_token'))
        return
      }
      if (!joplinUrl) {
        toast.error(t('settings.data.joplin.check.empty_url'))
        return
      }

      const joplinToken = await revealCredential(preferenceAddress('data.integration.joplin.token'))
      const response = await fetch(`${joplinUrl}notes?limit=1&token=${joplinToken}`)

      const data = await response.json()

      if (!response.ok || data?.error) {
        toast.error(t('settings.data.joplin.check.fail'))
        return
      }

      toast.success(t('settings.data.joplin.check.success'))
    } catch (error) {
      logger.error('Failed to check Joplin connection', error as Error)
      toast.error(`${t('settings.data.joplin.check.fail')}: ${formatErrorMessage(error)}`)
    }
  }

  const handleToggleJoplinExportReasoning = (checked: boolean) => {
    void setJoplinExportReasoning(checked)
  }

  const handleJoplinHelpClick = () => {
    void openExternalWebsite('https://joplinapp.org/help/apps/clipper')
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.joplin.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingRow id="setting-data-joplin-url" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.joplin.url')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.joplin.url')}
            type="text"
            value={joplinUrl || ''}
            onChange={handleJoplinUrlChange}
            onBlur={handleJoplinUrlBlur}
            className={dataSettingsInputClassName}
            placeholder={t('settings.data.joplin.url_placeholder')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-joplin-token" className="scroll-mt-6">
          <SettingRowTitle className="flex items-center gap-1.5">
            <span>{t('settings.data.joplin.token')}</span>
            <HelpTooltip
              content={t('settings.data.joplin.help')}
              placement="left"
              iconProps={{ className: 'text-text-2 cursor-pointer' }}
              onClick={handleJoplinHelpClick}
            />
          </SettingRowTitle>
          <RowFlex className={dataSettingsFieldActionsClassName}>
            <PreferenceSecretInput
              ref={secretRef}
              name="data.integration.joplin.token"
              label={t('settings.data.joplin.token')}
              className={dataSettingsInputClassName}
            />
            <Button onClick={handleJoplinConnectionCheck} variant="outline" className="h-8 shrink-0">
              {t('settings.data.joplin.check.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.joplin.export_reasoning.title')}{' '}
            <HelpTooltip content={t('settings.data.joplin.export_reasoning.help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={joplinExportReasoning}
            onCheckedChange={handleToggleJoplinExportReasoning}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default JoplinSettings
