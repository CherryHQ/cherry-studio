import { type FC, useCallback, useEffect, useRef, useState } from 'react'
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
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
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
  const [loadError, setLoadError] = useState<unknown>(null)
  // A rejected write rolls the preference back to empty, which would re-trigger automatic selection forever.
  const autoSelectRejectedRef = useRef(false)

  const saveVault = useCallback(
    async (preference: string, automatic = false) => {
      try {
        await setDefaultObsidianVault(preference)
      } catch (cause) {
        if (automatic) autoSelectRejectedRef.current = true
        logger.error('Failed to save Obsidian vault', cause as Error)
        toastAppError(t('common.save_failed'), cause, {
          source: 'settings.obsidian',
          operation: 'obsidian.vault.save',
          recordId: preference
        })
      }
    },
    [setDefaultObsidianVault, t]
  )

  useEffect(() => {
    const fetchVaults = async () => {
      try {
        setLoading(true)
        setLoadError(null)
        const vaultsData = getObsidianVaultOptions(await ipcApi.request('export.obsidian.get_vaults'))

        if (vaultsData.length === 0) {
          return
        }

        setVaults(vaultsData)

        if (!defaultObsidianVault && !autoSelectRejectedRef.current) {
          void saveVault(vaultsData[0].preference, true)
        }
      } catch (caught) {
        logger.error('Failed to fetch Obsidian vaults', caught as Error)
        setLoadError(caught)
      } finally {
        setLoading(false)
      }
    }

    void fetchVaults()
  }, [defaultObsidianVault, saveVault])

  const handleChange = (id: string) => {
    const vault = vaults.find((item) => item.id === id)
    if (vault) void saveVault(vault.preference)
  }

  const fetchFailureSummary = t('settings.data.obsidian.default_vault_fetch_error')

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
            ) : loadError != null ? (
              <ErrorNotice
                variant="inline"
                title={fetchFailureSummary}
                detail={
                  <ErrorDetailAction
                    error={loadError}
                    message={fetchFailureSummary}
                    source="settings.obsidian"
                    operation="obsidian.vaults.fetch"
                  />
                }
              />
            ) : (
              <EmptyState compact description={t('settings.data.obsidian.default_vault_no_vaults')} />
            )}
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default ObsidianSettings
