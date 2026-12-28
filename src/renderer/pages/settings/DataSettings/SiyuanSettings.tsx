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
import { preferenceAddress, revealCredential } from '@renderer/utils/vaultCredentials'

import {
  dataSettingsFirstGroupClassName,
  dataSettingsInputClassName,
  dataSettingsFieldActionsClassName
} from './dataSettingsStyles'

const logger = loggerService.withContext('SiyuanSettings')

const SiyuanSettings: FC = () => {
  const [siyuanApiUrl, setSiyuanApiUrl] = usePreference('data.integration.siyuan.api_url')
  const secretRef = useRef<SecretInputHandle>(null)
  const [siyuanBoxId, setSiyuanBoxId] = usePreference('data.integration.siyuan.box_id')
  const [siyuanRootPath, setSiyuanRootPath] = usePreference('data.integration.siyuan.root_path')

  const { t, i18n } = useTranslation()
  const { theme } = useTheme()

  const handleApiUrlChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setSiyuanApiUrl(e.target.value)
  }

  const handleBoxIdChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setSiyuanBoxId(e.target.value)
  }

  const handleRootPathChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    void setSiyuanRootPath(e.target.value)
  }

  const handleSiyuanHelpClick = () => {
    void openExternalWebsite(
      i18n.language.startsWith('zh')
        ? 'https://cherryai.com.cn/docs/zh-cn/pre-basic/data-settings/siyuan/'
        : 'https://cherryai.com/docs/en/pre-basic/data-settings/'
    )
  }

  const handleCheckConnection = async () => {
    if (!(await secretRef.current?.flush())) return
    const configured = await preferenceService.get('data.integration.siyuan.token')
    try {
      if (!siyuanApiUrl || !configured) {
        toast.error(t('settings.data.siyuan.check.empty_config'))
        return
      }

      const siyuanToken = await revealCredential(preferenceAddress('data.integration.siyuan.token'))
      const response = await fetch(`${siyuanApiUrl}/api/notebook/lsNotebooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Token ${siyuanToken}`
        }
      })

      if (!response.ok) {
        toast.error(t('settings.data.siyuan.check.fail'))
        return
      }

      const data = await response.json()
      if (data.code !== 0) {
        toast.error(t('settings.data.siyuan.check.fail'))
        return
      }

      toast.success(t('settings.data.siyuan.check.success'))
    } catch (error) {
      logger.error('Check Siyuan connection failed:', error as Error)
      toast.error(t('settings.data.siyuan.check.error'))
    }
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.siyuan.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingRow id="setting-data-siyuan-api-url" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.siyuan.api_url')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.siyuan.api_url')}
            className={dataSettingsInputClassName}
            type="text"
            value={siyuanApiUrl || ''}
            onChange={handleApiUrlChange}
            placeholder={t('settings.data.siyuan.api_url_placeholder')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-siyuan-token" className="scroll-mt-6">
          <SettingRowTitle className="flex items-center gap-1.5">
            <span>{t('settings.data.siyuan.token.label')}</span>
            <HelpTooltip
              content={t('settings.data.siyuan.token.help')}
              placement="left"
              iconProps={{ className: 'text-text-2 cursor-pointer' }}
              onClick={handleSiyuanHelpClick}
            />
          </SettingRowTitle>
          <RowFlex className={dataSettingsFieldActionsClassName}>
            <PreferenceSecretInput
              ref={secretRef}
              name="data.integration.siyuan.token"
              label={t('settings.data.siyuan.token.label')}
              className={dataSettingsInputClassName}
            />
            <Button onClick={handleCheckConnection} variant="outline" className="h-8 shrink-0">
              {t('settings.data.siyuan.check.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle>{t('settings.data.siyuan.box_id')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.siyuan.box_id')}
            className={dataSettingsInputClassName}
            type="text"
            value={siyuanBoxId || ''}
            onChange={handleBoxIdChange}
            placeholder={t('settings.data.siyuan.box_id_placeholder')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle>{t('settings.data.siyuan.root_path')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.siyuan.root_path')}
            className={dataSettingsInputClassName}
            type="text"
            value={siyuanRootPath || ''}
            onChange={handleRootPathChange}
            placeholder={t('settings.data.siyuan.root_path_placeholder')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default SiyuanSettings
