import { useRef, type FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Input, RowFlex } from '@cherrystudio/ui'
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

const logger = loggerService.withContext('YuqueSettings')

const isYuqueRepoResponse = (value: unknown): value is { data: { id: string | number } } => {
  if (!value || typeof value !== 'object') return false
  const data = (value as { data?: unknown }).data
  return Boolean(data && typeof data === 'object' && 'id' in data)
}

const YuqueSettings: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()

  const secretRef = useRef<SecretInputHandle>(null)
  const [yuqueUrl, setYuqueUrl] = usePreference('data.integration.yuque.url')
  const [, setYuqueRepoId] = usePreference('data.integration.yuque.repo_id')

  const handleYuqueRepoUrlChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setYuqueUrl(e.target.value)
  }

  const handleYuqueConnectionCheck = async () => {
    if (!(await secretRef.current?.flush())) return
    const configured = await preferenceService.get('data.integration.yuque.token')
    if (!configured) {
      toast.error(t('settings.data.yuque.check.empty_token'))
      return
    }
    if (!yuqueUrl) {
      toast.error(t('settings.data.yuque.check.empty_repo_url'))
      return
    }

    try {
      const yuqueToken = await revealCredential(preferenceAddress('data.integration.yuque.token'))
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
            <PreferenceSecretInput
              ref={secretRef}
              name="data.integration.yuque.token"
              label={t('settings.data.yuque.token')}
              className={dataSettingsInputClassName}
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
