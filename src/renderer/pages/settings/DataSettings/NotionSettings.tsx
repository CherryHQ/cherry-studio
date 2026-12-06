import { APIResponseError, Client } from '@notionhq/client'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, RowFlex, Switch, HelpTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { formatErrorMessage } from '@renderer/utils/error'
import { getNotionDataSourceId, NOTION_API_VERSION } from '@renderer/utils/notion'

const logger = loggerService.withContext('NotionSettings')

const NotionSettings: FC = () => {
  const [notionApiKey, setNotionApiKey] = usePreference('data.integration.notion.api_key')
  const [notionDatabaseID, setNotionDatabaseID] = usePreference('data.integration.notion.database_id')
  const [notionPageNameKey, setNotionPageNameKey] = usePreference('data.integration.notion.page_name_key')
  const [notionExportReasoning, setNotionExportReasoning] = usePreference('data.integration.notion.export_reasoning')

  const { t, i18n } = useTranslation()
  const { theme } = useTheme()

  const handleNotionTokenChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setNotionApiKey(e.target.value)
  }

  const handleNotionDatabaseIdChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setNotionDatabaseID(e.target.value)
  }

  const handleNotionPageNameKeyChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setNotionPageNameKey(e.target.value)
  }

  const handleNotionConnectionCheck = async () => {
    if (!notionApiKey?.trim()) {
      toast.error(t('settings.data.notion.check.empty_api_key'))
      return
    }
    if (!notionDatabaseID?.trim()) {
      toast.error(t('settings.data.notion.check.empty_database_id'))
      return
    }

    try {
      const notion = new Client({ auth: notionApiKey.trim(), notionVersion: NOTION_API_VERSION })
      const dataSourceId = await getNotionDataSourceId(notion, notionDatabaseID)

      if (dataSourceId) {
        toast.success(t('settings.data.notion.check.success'))
      } else {
        toast.error(t('settings.data.notion.check.single_data_source_required'))
      }
    } catch (error) {
      logger.error('Failed to check Notion connection', error as Error)
      toast.error(
        APIResponseError.isAPIResponseError(error)
          ? `HTTP ${error.status} · ${error.message}`
          : formatErrorMessage(error) || t('settings.data.notion.check.error')
      )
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
      <SettingGroup theme={theme}>
        <SettingRow id="setting-data-notion-database-id" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.notion.database_id')}</SettingRowTitle>
          <RowFlex className={`${settingsControlClasses.text} items-center gap-2`}>
            <Input
              type="text"
              value={notionDatabaseID || ''}
              onChange={handleNotionDatabaseIdChange}
              onBlur={handleNotionDatabaseIdChange}
              placeholder={t('settings.data.notion.database_id_placeholder')}
            />
          </RowFlex>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>{t('settings.data.notion.page_name_key')}</SettingRowTitle>
          <RowFlex className={`${settingsControlClasses.text} items-center gap-2`}>
            <Input
              type="text"
              value={notionPageNameKey || ''}
              onChange={handleNotionPageNameKeyChange}
              onBlur={handleNotionPageNameKeyChange}
              placeholder={t('settings.data.notion.page_name_key_placeholder')}
            />
          </RowFlex>
        </SettingRow>
        <SettingDivider />
        <SettingRow id="setting-data-notion-api-key" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.notion.api_key')}</SettingRowTitle>
          <RowFlex className={`${settingsControlClasses.text} items-center gap-2`}>
            <RowFlex className="w-full min-w-0 items-center gap-2">
              <Input
                type="password"
                value={notionApiKey || ''}
                onChange={handleNotionTokenChange}
                onBlur={handleNotionTokenChange}
                placeholder={t('settings.data.notion.api_key_placeholder')}
                style={{ width: '100%' }}
              />
              <Button onClick={handleNotionConnectionCheck} variant="outline" className="h-9 shrink-0">
                {t('settings.data.notion.check.button')}
              </Button>
            </RowFlex>
          </RowFlex>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.notion.export_reasoning.title')}{' '}
            <HelpTooltip content={t('settings.data.notion.export_reasoning.help')} />
          </SettingRowTitle>
          <Switch checked={notionExportReasoning} onCheckedChange={handleNotionExportReasoningChange} />
        </SettingRow>
      </SettingGroup>
    </>
  )
}

export default NotionSettings
