import { Client } from '@notionhq/client'
import { useRef, type FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Input, RowFlex, Switch } from '@cherrystudio/ui'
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
  dataSettingsFieldActionsClassName,
  dataSettingsFirstGroupClassName,
  dataSettingsInputClassName
} from './dataSettingsStyles'

const logger = loggerService.withContext('NotionSettings')

const NotionSettings: FC = () => {
  const secretRef = useRef<SecretInputHandle>(null)
  const [notionDatabaseID, setNotionDatabaseID] = usePreference('data.integration.notion.database_id')
  const [notionPageNameKey, setNotionPageNameKey] = usePreference('data.integration.notion.page_name_key')
  const [notionExportReasoning, setNotionExportReasoning] = usePreference('data.integration.notion.export_reasoning')

  const { t, i18n } = useTranslation()
  const { theme } = useTheme()

  const handleNotionDatabaseIdChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setNotionDatabaseID(e.target.value)
  }

  const handleNotionPageNameKeyChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setNotionPageNameKey(e.target.value)
  }

  const handleNotionConnectionCheck = async () => {
    if (!(await secretRef.current?.flush())) return
    const configured = await preferenceService.get('data.integration.notion.api_key')
    if (!configured?.trim()) {
      toast.error(t('settings.data.notion.check.empty_api_key'))
      return
    }
    if (!notionDatabaseID?.trim()) {
      toast.error(t('settings.data.notion.check.empty_database_id'))
      return
    }

    try {
      const notionApiKey = await revealCredential(preferenceAddress('data.integration.notion.api_key'))
      const notion = new Client({ auth: notionApiKey })
      const result = await notion.databases.retrieve({
        database_id: notionDatabaseID
      })

      if (result) {
        toast.success(t('settings.data.notion.check.success'))
      } else {
        toast.error(t('settings.data.notion.check.fail'))
      }
    } catch (error) {
      logger.error('Failed to check Notion connection', error as Error)
      toast.error(formatErrorMessage(error) || t('settings.data.notion.check.error'))
    }
  }

  const handleNotionExportReasoningChange = (checked: boolean) => {
    void setNotionExportReasoning(checked)
  }

  const handleNotionTitleClick = () => {
    void openExternalWebsite(
      `${i18n.language.startsWith('zh') ? 'https://cherryai.com.cn/docs/zh-cn' : 'https://cherryai.com/docs/en'}/pre-basic/data-settings/notion/`
    )
  }

  return (
    <>
      <SettingsPageHeader
        className="mb-5"
        title={
          <>
            {t('settings.data.notion.title')}
            <HelpTooltip
              content={t('settings.data.notion.help')}
              placement="right"
              iconProps={{ className: 'text-text-2 cursor-pointer' }}
              onClick={handleNotionTitleClick}
            />
          </>
        }
      />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingRow id="setting-data-notion-database-id" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.notion.database_id')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.notion.database_id')}
            className={dataSettingsInputClassName}
            type="text"
            value={notionDatabaseID || ''}
            onChange={handleNotionDatabaseIdChange}
            onBlur={handleNotionDatabaseIdChange}
            placeholder={t('settings.data.notion.database_id_placeholder')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle>{t('settings.data.notion.page_name_key')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.notion.page_name_key')}
            className={dataSettingsInputClassName}
            type="text"
            value={notionPageNameKey || ''}
            onChange={handleNotionPageNameKeyChange}
            onBlur={handleNotionPageNameKeyChange}
            placeholder={t('settings.data.notion.page_name_key_placeholder')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-notion-api-key" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.notion.api_key')}</SettingRowTitle>
          <RowFlex className={dataSettingsFieldActionsClassName}>
            <PreferenceSecretInput
              ref={secretRef}
              name="data.integration.notion.api_key"
              label={t('settings.data.notion.api_key')}
              className={dataSettingsInputClassName}
            />
            <Button onClick={handleNotionConnectionCheck} variant="outline" className="h-8 shrink-0">
              {t('settings.data.notion.check.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.notion.export_reasoning.title')}{' '}
            <HelpTooltip content={t('settings.data.notion.export_reasoning.help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={notionExportReasoning}
            onCheckedChange={handleNotionExportReasoningChange}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default NotionSettings
