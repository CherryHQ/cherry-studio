import type { FC } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  EmptyState,
  RowFlex,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import {
  findPreferredObsidianVault,
  getObsidianVaultOptions,
  type ObsidianVaultOption
} from '@renderer/utils/obsidianVault'

import {
  dataSettingsFieldActionsClassName,
  dataSettingsFirstGroupClassName,
  dataSettingsSelectContentClassName
} from './dataSettingsStyles'

const logger = loggerService.withContext('ObsidianSettings')

const ObsidianSettings: FC = () => {
  const { t } = useTranslation()

  const [defaultObsidianVault, setDefaultObsidianVault] = usePreference('data.integration.obsidian.default_vault')

  const [vaults, setVaults] = useState<ObsidianVaultOption[]>([])
  const [loading, setLoading] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const fetchVaults = async () => {
      try {
        setLoading(true)
        setError(null)
        const vaultsData = getObsidianVaultOptions(await ipcApi.request('export.obsidian.get_vaults'))

        if (vaultsData.length === 0) {
          setError(t('settings.data.obsidian.default_vault_no_vaults'))
          setLoading(false)
          return
        }

        setVaults(vaultsData)

        if (!defaultObsidianVault && vaultsData.length > 0) {
          void setDefaultObsidianVault(vaultsData[0].preference)
        }
      } catch (error) {
        logger.error('Failed to fetch Obsidian vaults', error as Error)
        setError(t('settings.data.obsidian.default_vault_fetch_error'))
      } finally {
        setLoading(false)
      }
    }

    void fetchVaults()
  }, [defaultObsidianVault, setDefaultObsidianVault, t])

  const handleChange = (id: string) => {
    const vault = vaults.find((item) => item.id === id)
    if (vault) void setDefaultObsidianVault(vault.preference)
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.obsidian.title')} />
      <SettingGroup variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingRow id="setting-data-obsidian-default-vault" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.obsidian.default_vault')}</SettingRowTitle>
          <RowFlex className={dataSettingsFieldActionsClassName}>
            {loading ? (
              <Spinner text={t('common.loading')} />
            ) : vaults.length > 0 ? (
              <Select value={findPreferredObsidianVault(vaults, defaultObsidianVault)?.id} onValueChange={handleChange}>
                <SelectTrigger
                  size="sm"
                  aria-label={t('settings.data.obsidian.default_vault')}
                  className="w-full min-w-0">
                  <SelectValue placeholder={t('settings.data.obsidian.default_vault_placeholder')} />
                </SelectTrigger>
                <SelectContent className={dataSettingsSelectContentClassName}>
                  {vaults.map((vault) => (
                    <SelectItem key={vault.id} value={vault.id}>
                      {vault.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <EmptyState compact description={error || t('settings.data.obsidian.default_vault_no_vaults')} />
            )}
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default ObsidianSettings
