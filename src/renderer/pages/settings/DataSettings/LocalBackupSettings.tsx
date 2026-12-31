import dayjs from 'dayjs'
import { FolderOpen, RefreshCw, Save } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, RowFlex } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { LocalBackupManager } from '@renderer/components/LocalBackupManager'
import { LocalBackupModal, useLocalBackupModal } from '@renderer/components/LocalBackupModals'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { useBackupSyncState } from '@renderer/hooks/useBackupSyncState'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import type { AppInfo } from '@renderer/types/app'
import { cn } from '@renderer/utils/style'

import { BackupIntervalRow, BackupRetentionRow, BackupSyncStartRow, CompactBackupRow } from './BackupSettingsRows'
import {
  dataSettingsFirstGroupClassName,
  dataSettingsActionsClassName,
  dataSettingsFieldActionsClassName,
  dataSettingsInlineInputClassName
} from './dataSettingsStyles'

const logger = loggerService.withContext('LocalBackupSettings')
const SYNC_STATUS_COLOR = 'var(--muted-foreground)'

const LocalBackupSettings: React.FC = () => {
  const [, setLocalBackupAutoSync] = usePreference('data.backup.local.auto_sync')
  const [localBackupDir, setLocalBackupDir] = usePreference('data.backup.local.dir')
  const [localBackupMaxBackups, setLocalBackupMaxBackups] = usePreference('data.backup.local.max_backups')
  const [localBackupSkipBackupFile, setLocalBackupSkipBackupFile] = usePreference('data.backup.local.skip_backup_file')
  const [localBackupSyncInterval, setLocalBackupSyncInterval] = usePreference('data.backup.local.sync_interval')
  const [localBackupSyncStart, setLocalBackupSyncStart] = usePreference('data.backup.local.sync_start')

  const [resolvedLocalBackupDir, setResolvedLocalBackupDir] = useState<string | undefined>(undefined)
  const [localBackupDirDraft, setLocalBackupDirDraft] = useState(localBackupDir)
  const [backupManagerVisible, setBackupManagerVisible] = useState(false)

  const [appInfo, setAppInfo] = useState<AppInfo>()

  useEffect(() => {
    void ipcApi.request('app.get_info').then(setAppInfo)
  }, [])

  useEffect(() => {
    if (localBackupDir) {
      void ipcApi.request('app.path.resolve', localBackupDir).then(setResolvedLocalBackupDir)
    }
  }, [localBackupDir])

  useEffect(() => {
    setLocalBackupDirDraft(localBackupDir)
  }, [localBackupDir])

  const { theme } = useTheme()

  const { t } = useTranslation()

  const localBackupSync = useBackupSyncState('local')

  const onSyncIntervalChange = async (value: number) => {
    await setLocalBackupSyncInterval(value)
    if (value === 0) {
      await setLocalBackupAutoSync(false)
    } else {
      await setLocalBackupAutoSync(true)
    }
  }

  const checkLocalBackupDirValid = async (dir: string) => {
    if (dir === '') {
      return false
    }

    const resolvedDir = await ipcApi.request('app.path.resolve', dir)
    const info = appInfo ?? (await ipcApi.request('app.get_info'))

    // check new local backup dir is not in app data path
    // if is in app data path, show error
    if (await ipcApi.request('app.path.is_inside', { childPath: resolvedDir, parentPath: info.appDataPath })) {
      toast.error(t('settings.data.local.directory.select_error_app_data_path'))
      return false
    }

    // check new local backup dir is not in app install path
    // if is in app install path, show error
    if (await ipcApi.request('app.path.is_inside', { childPath: resolvedDir, parentPath: info.installPath })) {
      toast.error(t('settings.data.local.directory.select_error_in_app_install_path'))
      return false
    }

    // check new app data path has write permission
    const hasWritePermission = await ipcApi.request('app.path.has_write_permission', resolvedDir)
    if (!hasWritePermission) {
      toast.error(t('settings.data.local.directory.select_error_write_permission'))
      return false
    }

    return true
  }

  const handleLocalBackupDirChange = async (value: string) => {
    if (value === localBackupDir) {
      setLocalBackupDirDraft(localBackupDir)
      return
    }

    if (value === '') {
      await handleClearDirectory()
      return
    }

    if (await checkLocalBackupDirValid(value)) {
      await setLocalBackupDir(value)
      setLocalBackupDirDraft(value)
      setResolvedLocalBackupDir(await ipcApi.request('app.path.resolve', value))

      await setLocalBackupAutoSync(true)
      return
    }

    setLocalBackupDirDraft(localBackupDir)
  }

  const onMaxBackupsChange = (value: number) => {
    void setLocalBackupMaxBackups(value)
  }

  const handleBrowseDirectory = async () => {
    try {
      const newLocalBackupDir = await ipcApi.request('file.select_folder', {
        title: t('settings.data.local.directory.select_title'),
        canCreateDirectory: true
      })

      if (!newLocalBackupDir) {
        return
      }

      await handleLocalBackupDirChange(newLocalBackupDir)
    } catch (error) {
      logger.error('Failed to select directory:', error as Error)
    }
  }

  const handleClearDirectory = async () => {
    setLocalBackupDirDraft('')
    await setLocalBackupDir('')
    await setLocalBackupAutoSync(false)
  }

  const renderSyncStatus = () => {
    if (!localBackupDir) return null

    if (!localBackupSync.lastSyncTime && !localBackupSync.syncing && !localBackupSync.lastSyncError) {
      return <span style={{ color: SYNC_STATUS_COLOR }}>{t('settings.data.local.noSync')}</span>
    }

    return (
      <RowFlex className="items-center gap-1.25">
        {localBackupSync.syncing && <RefreshCw className="animate-spin" size={14} />}
        {localBackupSync.lastSyncTime && (
          <span style={{ color: SYNC_STATUS_COLOR }}>
            {t('settings.data.local.lastSync')}: {dayjs(localBackupSync.lastSyncTime).format('HH:mm:ss')}
          </span>
        )}
      </RowFlex>
    )
  }

  const renderSyncError = () => {
    if (!localBackupDir || localBackupSync.syncing || !localBackupSync.lastSyncError) return null

    return (
      <ErrorNotice
        variant="inline"
        className="mb-2"
        title={t('settings.data.local.syncError')}
        detail={
          <ErrorDetailAction
            error={localBackupSync.lastSyncError}
            message={t('settings.data.local.syncError')}
            source="settings.data.local"
            operation="backup.sync"
          />
        }
      />
    )
  }

  const { isModalVisible, handleBackup, handleCancel, backuping, customFileName, setCustomFileName, showBackupModal } =
    useLocalBackupModal(resolvedLocalBackupDir)

  const showBackupManager = () => {
    setBackupManagerVisible(true)
  }

  const closeBackupManager = () => {
    setBackupManagerVisible(false)
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.local.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingRow id="setting-data-local-backup-directory" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.local.directory.label')}</SettingRowTitle>
          <RowFlex className={dataSettingsFieldActionsClassName}>
            <Input
              aria-label={t('settings.data.local.directory.label')}
              value={localBackupDirDraft}
              onChange={(e) => setLocalBackupDirDraft(e.target.value)}
              onBlur={(e) => void handleLocalBackupDirChange(e.target.value)}
              placeholder={t('settings.data.local.directory.placeholder')}
              className={dataSettingsInlineInputClassName}
            />
            <Button className="h-8" onClick={handleBrowseDirectory} variant="outline">
              <FolderOpen size={14} />
              {t('common.browse')}
            </Button>
            <Button className="h-8" onClick={handleClearDirectory} disabled={!localBackupDir} variant="outline">
              {t('common.clear')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={cn(!localBackupDir && 'text-foreground-disabled')}>
            {t('settings.general.backup.title')}
          </SettingRowTitle>
          <RowFlex className={dataSettingsActionsClassName}>
            <Button className="h-8" onClick={showBackupModal} disabled={!localBackupDir || backuping} variant="outline">
              <Save size={14} />
              {t('settings.general.backup.button')}
            </Button>
            <Button className="h-8" onClick={showBackupManager} disabled={!localBackupDir} variant="outline">
              <FolderOpen size={14} />
              {t('settings.general.restore.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <BackupIntervalRow
          backend="local"
          value={localBackupSyncInterval}
          onChange={onSyncIntervalChange}
          disabled={!localBackupDir}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <BackupSyncStartRow
          value={localBackupSyncStart}
          onChange={(value) => void setLocalBackupSyncStart(value)}
          disabled={!localBackupDir || localBackupSyncInterval === 0}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <BackupRetentionRow
          backend="local"
          value={localBackupMaxBackups}
          onChange={onMaxBackupsChange}
          disabled={!localBackupDir}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <CompactBackupRow
          checked={localBackupSkipBackupFile}
          onChange={(value) => void setLocalBackupSkipBackupFile(value)}
        />
        {localBackupDir && localBackupSync && localBackupSyncInterval > 0 && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.data.local.syncStatus')}</SettingRowTitle>
              {renderSyncStatus()}
            </SettingRow>
            {renderSyncError()}
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <LocalBackupModal
        isModalVisible={isModalVisible}
        handleBackup={handleBackup}
        handleCancel={handleCancel}
        backuping={backuping}
        customFileName={customFileName}
        setCustomFileName={setCustomFileName}
      />
      <LocalBackupManager
        visible={backupManagerVisible}
        onClose={closeBackupManager}
        localBackupDir={resolvedLocalBackupDir}
      />
    </>
  )
}

export default LocalBackupSettings
