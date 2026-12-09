import { FolderOpen, FolderOutput, SaveIcon } from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  RowFlex,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tooltip,
  HelpTooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingHelpText,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { AppInfo } from '@renderer/types/app'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import type { CacheCleanupSizeSnapshot } from '@shared/types/cacheCleanupIpc'
import { LOG_RETENTION_DAYS } from '@shared/types/logger'
import type { UserDataRelocationValidationReason } from '@shared/types/userDataRelocation'

import BackupPopup from './BackupPopup'
import ClearCachePopup from './ClearCachePopup'
import {
  beginLegacyV1Cleanup,
  clearLegacyV1BrowserData,
  finalizeLegacyV1Cleanup,
  mergeLegacyV1CleanupResults
} from './legacyV1BrowserData'
import ModelSettingsConflictPopup from './ModelSettingsConflictPopup'
import RestorePopup from './RestorePopup'

const DATA_SETTINGS_SUBTLE_TEXT_COLOR = 'var(--foreground-tertiary)'
const logger = loggerService.withContext('BasicDataSettings')

const BasicDataSettings: React.FC = () => {
  const { t } = useTranslation()
  const modelSettingsImportActive = useRef(false)
  const [importingModelSettings, setImportingModelSettings] = useState(false)
  const [appInfo, setAppInfo] = useState<AppInfo>()
  const [cacheSize, setCacheSize] = useState<CacheCleanupSizeSnapshot | null>()
  const [clearingCache, setClearingCache] = useState(false)
  const { theme } = useTheme()
  const [skipBackupFile, setSkipBackupFile] = usePreference('data.backup.general.skip_backup_file')
  const [enableDataCollection, setEnableDataCollection] = usePreference('app.privacy.data_collection.enabled')
  const [logRetentionDays, setLogRetentionDays] = usePreference('app.logs.retention_days')
  const refreshCacheSize = useCallback(async () => {
    try {
      const response = await ipcApi.request('app.cache_cleanup.inspect', { groups: ['normal_cache'] })
      setCacheSize(response.results[0]?.size ?? null)
    } catch (error) {
      logger.warn('Failed to inspect normal cache size', error as Error)
      setCacheSize(null)
    }
  }, [])

  useEffect(() => {
    void ipcApi.request('app.get_info').then(setAppInfo)
    void refreshCacheSize()
  }, [refreshCacheSize])

  const handleSelectAppDataPath = async () => {
    if (!appInfo || !appInfo.appDataPath) {
      return
    }

    const newAppDataPath = await window.api.file.selectFolder({
      title: t('settings.data.app_data.select_title'),
      properties: ['openDirectory', 'createDirectory']
    })

    if (!newAppDataPath) {
      return
    }

    const inspection = await ipcApi.request('app.user_data_relocation.inspect', { path: newAppDataPath })
    if (!inspection.valid) {
      showRelocationValidationError(inspection.reason)
      return
    }

    void showMigrationConfirmModal(appInfo.appDataPath, newAppDataPath, !inspection.targetEmpty)
  }

  const showRelocationValidationError = (reason: UserDataRelocationValidationReason) => {
    if (reason === 'target_root') {
      toast.error(t('settings.data.app_data.select_error_root_path'))
    } else if (reason === 'same_path' || reason === 'target_inside_source' || reason === 'target_contains_source') {
      toast.error(t('settings.data.app_data.select_error_same_path'))
    } else if (reason === 'target_protected') {
      toast.error(t('settings.data.app_data.select_error_protected_path'))
    } else if (reason === 'target_in_use') {
      toast.error(t('settings.data.app_data.select_error'))
    } else if (reason === 'target_not_empty') {
      toast.error(t('settings.data.app_data.select_not_empty_dir'))
    } else if (
      reason === 'target_parent_unwritable' ||
      reason === 'source_missing' ||
      reason === 'target_not_directory'
    ) {
      toast.error(t('settings.data.app_data.select_error_write_permission'))
    } else {
      toast.error(t('settings.data.app_data.path_change_failed'))
    }
  }

  const showMigrationConfirmModal = async (originalPath: string, newPath: string, targetNotEmpty: boolean) => {
    let shouldCopyData = !targetNotEmpty

    const PathsContent = () => (
      <div>
        <MigrationPathRow>
          <MigrationPathLabel>{t('settings.data.app_data.original_path')}:</MigrationPathLabel>
          <MigrationPathValue>{originalPath}</MigrationPathValue>
        </MigrationPathRow>
        <MigrationPathRow style={{ marginTop: '16px' }}>
          <MigrationPathLabel>{t('settings.data.app_data.new_path')}:</MigrationPathLabel>
          <MigrationPathValue>{newPath}</MigrationPathValue>
        </MigrationPathRow>
      </div>
    )

    const CopyDataContent = () => (
      <div>
        <MigrationPathRow style={{ marginTop: '20px', flexDirection: 'row', alignItems: 'center' }}>
          <Switch
            defaultChecked={shouldCopyData}
            onCheckedChange={(checked) => (shouldCopyData = checked)}
            disabled={targetNotEmpty}
            className="mr-2"
          />
          <MigrationPathLabel style={{ fontWeight: 'normal', fontSize: '14px' }}>
            {t('settings.data.app_data.copy_data_option')}
          </MigrationPathLabel>
        </MigrationPathRow>
      </div>
    )

    const confirmed = await popup.confirm({
      title: <div style={{ fontSize: '18px', fontWeight: 600 }}>{t('settings.data.app_data.migration_title')}</div>,
      className: 'migration-modal',
      width: 'min(600px, 90vw)',
      style: { minHeight: '400px' },
      content: (
        <MigrationModalContent>
          <PathsContent />
          <CopyDataContent />
          <MigrationNotice>
            <p style={{ color: 'var(--warning)' }}>{t('settings.data.app_data.restart_notice')}</p>
            <p style={{ color: DATA_SETTINGS_SUBTLE_TEXT_COLOR, marginTop: '8px' }}>
              {targetNotEmpty
                ? t('settings.data.app_data.switch_existing_notice')
                : t('settings.data.app_data.copy_time_notice')}
            </p>
          </MigrationNotice>
        </MigrationModalContent>
      ),
      centered: true,
      okButtonProps: {
        danger: true
      },
      okText: t('common.confirm'),
      cancelText: t('common.cancel')
    })
    if (!confirmed) return

    try {
      await ipcApi.request('app.user_data_relocation.request', {
        path: newPath,
        copy: shouldCopyData
      })
      toast.info({
        title: t('settings.data.app_data.restart_notice'),
        timeout: 2000
      })
      window.setTimeout(() => {
        void ipcApi.request('app.relaunch')
      }, 500)
    } catch (error) {
      logger.error('Failed to change application data path', error as Error)
      toast.error(t('settings.data.app_data.path_change_failed'))
    }
  }

  const handleOpenPath = (path?: string) => {
    if (!path) return
    if (path?.endsWith('log')) {
      const dirPath = path.split(/[/\\]/).slice(0, -1).join('/')
      void ipcApi.request('system.shell.open_path', dirPath)
    } else {
      void ipcApi.request('system.shell.open_path', path)
    }
  }

  const handleClearCache = () => {
    if (clearingCache) return

    void ClearCachePopup.show({
      onClear: async (groups) => {
        setClearingCache(true)
        try {
          const legacyRequested = groups.includes('legacy_v1')
          const legacyMarkerReady = !legacyRequested || beginLegacyV1Cleanup()
          const runnableGroups = legacyMarkerReady ? groups : groups.filter((group) => group !== 'legacy_v1')
          const mainResult =
            runnableGroups.length > 0
              ? await ipcApi.request('app.cache_cleanup.run', { groups: runnableGroups })
              : { results: [] }
          const results = [...mainResult.results]

          if (legacyRequested && legacyMarkerReady) {
            const legacyIndex = results.findIndex(({ group }) => group === 'legacy_v1')
            const mainLegacyResult = results[legacyIndex]
            if (mainLegacyResult) {
              try {
                results[legacyIndex] = finalizeLegacyV1Cleanup(
                  mergeLegacyV1CleanupResults(
                    mainLegacyResult,
                    await clearLegacyV1BrowserData(() =>
                      toast.warning(t('settings.data.clear_cache.waiting_for_legacy_database'))
                    )
                  )
                )
              } catch (error) {
                logger.error('Legacy browser data cleanup failed', error as Error)
                results[legacyIndex] = { group: 'legacy_v1', status: 'failed' }
              }
            }
          } else if (legacyRequested) {
            results.push({ group: 'legacy_v1', status: 'failed' })
          }

          const remaining = groups.filter(
            (group) =>
              !results.some((result) => result.group === group && ['cleared', 'not_found'].includes(result.status))
          )
          if (remaining.length > 0) {
            toast.warning(t('settings.data.clear_cache.partial_success'))
          } else {
            toast.success(t('settings.data.clear_cache.success'))
          }
          return remaining
        } catch (error) {
          logger.error('Cache cleanup failed', error as Error)
          toast.error(t('settings.data.clear_cache.error'))
          return groups
        } finally {
          setClearingCache(false)
          void refreshCacheSize()
        }
      }
    })
  }

  const handleDataReset = async () => {
    const confirmed = await popup.confirm({
      title: t('settings.data.data_reset.confirm_title'),
      content: t('settings.data.data_reset.confirm_content'),
      okText: t('common.confirm'),
      cancelText: t('common.cancel'),
      centered: true,
      okButtonProps: {
        danger: true
      }
    })
    if (!confirmed) return

    try {
      await ipcApi.request('app.data_reset.request')
    } catch (error) {
      toast.error(t('settings.data.data_reset.error'))
    }
  }

  const handleExportModelSettings = async () => {
    const confirmed = await popup.confirm({
      title: t('settings.data.model_settings.export_title'),
      content: t('settings.data.model_settings.export_warning'),
      okText: t('settings.data.model_settings.export_button'),
      cancelText: t('common.cancel'),
      centered: true
    })
    if (!confirmed) return

    try {
      const { filePath } = await ipcApi.request('model_settings.export')
      if (filePath) toast.success(t('settings.data.model_settings.export_success'))
    } catch (error) {
      toast.error(t('settings.data.model_settings.export_error'))
    }
  }

  const handleImportModelSettings = async () => {
    if (modelSettingsImportActive.current) return
    modelSettingsImportActive.current = true
    setImportingModelSettings(true)
    try {
      const preview = await ipcApi.request('model_settings.import_preview')
      if (!preview) return

      const decisions =
        preview.conflicts.length > 0 ? await ModelSettingsConflictPopup.show({ conflicts: preview.conflicts }) : {}
      if (decisions === null) return

      const result = await ipcApi.request('model_settings.import_apply', { handle: preview.handle, decisions })
      const importDetails = [...result.failed, ...(result.warnings ?? [])]
      if (result.failed.length > 0) {
        toast.warning(t('settings.data.model_settings.import_partial', { count: result.failed.length }))
      } else {
        toast.success(
          t('settings.data.model_settings.import_success', {
            created: result.created,
            replaced: result.replaced,
            skipped: result.skipped
          })
        )
      }
      if (importDetails.length > 0) {
        await popup.info({
          title: t(
            result.failed.length > 0
              ? 'settings.data.model_settings.import_error'
              : 'settings.data.model_settings.title'
          ),
          content: (
            <ul className="max-h-80 list-disc space-y-2 overflow-y-auto break-all pl-5">
              {importDetails.map((failure, index) => (
                <li key={`${failure.kind}:${failure.id}:${index}`}>
                  {t(`settings.data.model_settings.conflict_${failure.kind}`)}: {failure.id},{' '}
                  {failure.reason === 'provider_not_imported' || failure.reason === 'adapter_family_dropped'
                    ? t(`settings.data.model_settings.${failure.reason}`)
                    : failure.reason}
                </li>
              ))}
            </ul>
          )
        })
      }
    } catch (error) {
      toast.error(t('settings.data.model_settings.import_error'))
    } finally {
      modelSettingsImportActive.current = false
      setImportingModelSettings(false)
    }
  }

  return (
    <>
      <SettingsPageHeader title={t('settings.data.data.title')} />
      <SettingGroup theme={theme}>
        <SettingTitle>{t('settings.data.title')}</SettingTitle>
        <SettingDivider />
        <SettingRow id="setting-data-data-backup-restore" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.general.backup.title')}</SettingRowTitle>
          <RowFlex className="justify-between gap-1.25">
            <Button onClick={() => BackupPopup.show()} variant="outline">
              <SaveIcon size={14} />
              {t('settings.general.backup.button')}
            </Button>
            <Button onClick={() => RestorePopup.show()} variant="outline">
              <FolderOpen size={14} />
              {t('settings.general.restore.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider />
        <SettingRow id="setting-data-data-model-settings" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.model_settings.title')}</SettingRowTitle>
          <RowFlex className="justify-between gap-1.25">
            <Button onClick={handleExportModelSettings} variant="outline">
              <SaveIcon size={14} />
              {t('settings.data.model_settings.export_button')}
            </Button>
            <Button onClick={handleImportModelSettings} disabled={importingModelSettings} variant="outline">
              <FolderOpen size={14} />
              {t('settings.data.model_settings.import_button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingRow>
          <SettingHelpText>{t('settings.data.model_settings.description')}</SettingHelpText>
        </SettingRow>

        <SettingRow id="setting-data-data-skip-file-data" className="scroll-mt-6">
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.backup.skip_file_data_title')}{' '}
            <HelpTooltip content={t('settings.data.backup.skip_file_data_help')} />
          </SettingRowTitle>
          <Switch checked={skipBackupFile} onCheckedChange={(value) => void setSkipBackupFile(value)} />
        </SettingRow>
      </SettingGroup>
      <SettingGroup theme={theme}>
        <SettingTitle>{t('settings.data.data.title')}</SettingTitle>
        <SettingDivider />
        <SettingRow id="setting-data-data-app-data" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.app_data.label')}</SettingRowTitle>
          <PathRow>
            <PathText
              style={{ color: DATA_SETTINGS_SUBTLE_TEXT_COLOR }}
              onClick={() => handleOpenPath(appInfo?.appDataPath)}>
              {appInfo?.appDataPath}
            </PathText>
            <Tooltip title={t('settings.data.app_data.select')}>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('settings.data.app_data.select')}
                onClick={handleSelectAppDataPath}>
                <FolderOutput size={16} />
              </Button>
            </Tooltip>
            <RowFlex className="ml-2 gap-1.25">
              <Button onClick={() => handleOpenPath(appInfo?.appDataPath)} variant="outline">
                {t('settings.data.app_data.open')}
              </Button>
            </RowFlex>
          </PathRow>
        </SettingRow>
        <SettingDivider />
        <SettingRow id="setting-data-data-app-logs" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.app_logs.label')}</SettingRowTitle>
          <PathRow>
            <PathText
              style={{ color: DATA_SETTINGS_SUBTLE_TEXT_COLOR }}
              onClick={() => handleOpenPath(appInfo?.logsPath)}>
              {appInfo?.logsPath}
            </PathText>
            <RowFlex className="ml-2 gap-1.25">
              <Button onClick={() => handleOpenPath(appInfo?.logsPath)} variant="outline">
                {t('settings.data.app_logs.button')}
              </Button>
            </RowFlex>
          </PathRow>
        </SettingRow>
        <SettingDivider />
        <SettingRow id="setting-data-data-log-retention" className="scroll-mt-6">
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.log_retention.label')} <HelpTooltip content={t('settings.data.log_retention.help')} />
          </SettingRowTitle>
          <Select value={String(logRetentionDays)} onValueChange={(value) => void setLogRetentionDays(Number(value))}>
            <SelectTrigger
              variant="ghost"
              size="sm"
              className={settingsControlClasses.select}
              aria-label={t('settings.data.log_retention.label')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LOG_RETENTION_DAYS.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {t('settings.data.log_retention.days', { days })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider />
        <SettingRow id="setting-data-data-clear-cache" className="scroll-mt-6">
          <SettingRowTitle>
            {t('settings.data.clear_cache.title')}
            {cacheSize !== undefined && (
              <CacheText>
                (
                {cacheSize === null || cacheSize.bytes === null
                  ? t('settings.data.clear_cache.unavailable')
                  : cacheSize.completeness === 'partial'
                    ? t('settings.data.clear_cache.total_partial', {
                        size: formatFileSize(cacheSize.bytes)
                      })
                    : t('settings.data.clear_cache.approximately', {
                        size: formatFileSize(cacheSize.bytes)
                      })}
                )
              </CacheText>
            )}
          </SettingRowTitle>
          <RowFlex className="gap-1.25">
            <Button onClick={handleClearCache} variant="outline" loading={clearingCache}>
              {t('settings.data.clear_cache.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider />
        <SettingRow id="setting-data-data-reset" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.data_reset.title')}</SettingRowTitle>
          <RowFlex className="gap-1.25">
            <Button onClick={handleDataReset} variant="destructive">
              {t('settings.data.data_reset.button')}
            </Button>
          </RowFlex>
        </SettingRow>
      </SettingGroup>
      <SettingGroup theme={theme}>
        <SettingTitle>{t('settings.privacy.title')}</SettingTitle>
        <SettingDivider />
        <SettingRow id="setting-data-data-privacy-mode" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.privacy.enable_privacy_mode')}</SettingRowTitle>
          <Switch
            checked={enableDataCollection}
            onCheckedChange={(v) => {
              void setEnableDataCollection(v)
            }}
          />
        </SettingRow>
      </SettingGroup>
    </>
  )
}

const CacheText = ({ className, ...props }: React.ComponentPropsWithoutRef<'span'>) => (
  <span
    className={cn('ml-1.25 inline-block text-left align-middle text-xs leading-4 text-foreground-tertiary', className)}
    {...props}
  />
)

const PathText = ({ className, ...props }: React.ComponentPropsWithoutRef<'span'>) => (
  <span
    className={cn('ml-1.25 inline-block min-w-0 flex-1 cursor-pointer truncate text-right align-middle', className)}
    {...props}
  />
)

const PathRow = ({ className, ...props }: React.ComponentPropsWithoutRef<typeof RowFlex>) => (
  <RowFlex className={cn('w-0 min-w-0 flex-1 items-center gap-1.25', className)} {...props} />
)

const MigrationModalContent = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex flex-col py-5 pb-2.5', className)} {...props} />
)

const MigrationNotice = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('mt-6 text-sm', className)} {...props} />
)

const MigrationPathRow = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex flex-col gap-1.25', className)} {...props} />
)

const MigrationPathLabel = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('text-[15px] font-semibold text-foreground', className)} {...props} />
)

const MigrationPathValue = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div
    className={cn(
      'rounded border border-border bg-background-subtle px-3 py-2 text-sm break-all text-muted-foreground',
      className
    )}
    {...props}
  />
)

export default BasicDataSettings
