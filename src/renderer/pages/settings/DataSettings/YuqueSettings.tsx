import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Input, RowFlex } from '@cherrystudio/ui'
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
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { formatErrorMessage } from '@renderer/utils/error'

import {
  dataSettingsFirstGroupClassName,
  dataSettingsInputClassName,
  dataSettingsFieldActionsClassName,
  dataSettingsInlineInputClassName
} from './dataSettingsStyles'

const logger = loggerService.withContext('YuqueSettings')

const isYuqueRepoResponse = (value: unknown): value is { data: { id: string | number } } => {
  if (!value || typeof value !== 'object') return false
  const data = (value as { data?: unknown }).data
  return Boolean(data && typeof data === 'object' && 'id' in data)
}

const YuqueSettings: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()

  const [yuqueToken, setYuqueToken] = usePreference('data.integration.yuque.token')
  const [yuqueUrl, setYuqueUrl] = usePreference('data.integration.yuque.url')
  const [, setYuqueRepoId] = usePreference('data.integration.yuque.repo_id')

  const handleYuqueTokenChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setYuqueToken(e.target.value)
  }

  const handleYuqueRepoUrlChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setYuqueUrl(e.target.value)
  }

  const handleYuqueConnectionCheck = async () => {
    if (!yuqueToken) {
      toast.error(t('settings.data.yuque.check.empty_token'))
      return
    }
    if (!yuqueUrl) {
      toast.error(t('settings.data.yuque.check.empty_repo_url'))
      return
    }

    try {
      const response = await fetch('https://www.yuque.com/api/v2/hello', {
        headers: {
          'X-Auth-Token': yuqueToken
        }
      })

      if (!response.ok) {
        toast.error(t('settings.data.yuque.check.fail'))
        return
      }
      const yuqueSlug = yuqueUrl.replace('https://www.yuque.com/', '')
      const repoIDResponse = await fetch(`https://www.yuque.com/api/v2/repos/${yuqueSlug}`, {
        headers: {
          'X-Auth-Token': yuqueToken
        }
      })
      if (!repoIDResponse.ok) {
        toast.error(t('settings.data.yuque.check.fail'))
        return
      }
      const data = (await repoIDResponse.json()) as unknown
      if (!isYuqueRepoResponse(data)) {
        logger.error('Invalid Yuque repo response')
        toast.error(t('settings.data.yuque.check.fail'))
        return
      }
      await setYuqueRepoId(String(data.data.id))
      toast.success(t('settings.data.yuque.check.success'))
    } catch (error) {
      logger.error('Failed to check Yuque connection', error as Error)
      toast.error(formatErrorMessage(error) || t('settings.data.yuque.check.fail'))
    }
  }

  const handleYuqueHelpClick = () => {
    void openExternalWebsite('https://www.yuque.com/settings/tokens')
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.yuque.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingRow id="setting-data-yuque-repo-url" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.yuque.repo_url')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.yuque.repo_url')}
            className={dataSettingsInputClassName}
            type="text"
            value={yuqueUrl || ''}
            onChange={handleYuqueRepoUrlChange}
            placeholder={t('settings.data.yuque.repo_url_placeholder')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-yuque-token" className="scroll-mt-6">
          <SettingRowTitle>
            {t('settings.data.yuque.token')}
            <HelpTooltip
              content={t('settings.data.yuque.help')}
              placement="left"
              iconProps={{
                className: 'text-text-2 cursor-pointer'
              }}
              onClick={handleYuqueHelpClick}
            />
          </SettingRowTitle>
          <RowFlex className={dataSettingsFieldActionsClassName}>
            <Input
              aria-label={t('settings.data.yuque.token')}
              type="password"
              value={yuqueToken || ''}
              onChange={handleYuqueTokenChange}
              onBlur={handleYuqueTokenChange}
              placeholder={t('settings.data.yuque.token_placeholder')}
              className={dataSettingsInlineInputClassName}
            />
            <Button onClick={handleYuqueConnectionCheck} variant="outline" className="h-8 shrink-0">
              {t('settings.data.yuque.check.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default YuqueSettings
