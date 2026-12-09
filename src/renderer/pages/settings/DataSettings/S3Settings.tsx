import dayjs from 'dayjs'
import { FolderOpen, RefreshCw, Save } from 'lucide-react'
import type { FC } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, RowFlex, Switch, WarnTooltip, HelpTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import AppLogo from '@renderer/assets/images/logo.png'
import { S3BackupManager } from '@renderer/components/S3BackupManager'
import { S3BackupModal, useS3BackupModal } from '@renderer/components/S3Modals'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useBackupSyncState } from '@renderer/hooks/useBackupSyncState'
import { useMiniAppPopup } from '@renderer/hooks/useMiniAppPopup'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

import { DataSettingsSelect } from './DataSettingsSelect'
import {
  dataSettingsActionsClassName,
  dataSettingsFirstGroupClassName,
  dataSettingsInputClassName
} from './dataSettingsStyles'

const SYNC_STATUS_COLOR = 'var(--muted-foreground)'

const S3Settings: FC = () => {
  const [s3AutoSync, setS3AutoSync] = usePreference('data.backup.s3.auto_sync')
  const [s3Endpoint, setS3Endpoint] = usePreference('data.backup.s3.endpoint')
  const [s3Region, setS3Region] = usePreference('data.backup.s3.region')
  const [s3Bucket, setS3Bucket] = usePreference('data.backup.s3.bucket')
  const [s3AccessKeyId, setS3AccessKeyId] = usePreference('data.backup.s3.access_key_id')
  const [s3SecretAccessKey, setS3SecretAccessKey] = usePreference('data.backup.s3.secret_access_key')
  const [s3Root, setS3Root] = usePreference('data.backup.s3.root')
  const [s3SkipBackupFile, setS3SkipBackupFile] = usePreference('data.backup.s3.skip_backup_file')
  const [s3SyncInterval, setS3SyncInterval] = usePreference('data.backup.s3.sync_interval')
  const [s3MaxBackups, setS3MaxBackups] = usePreference('data.backup.s3.max_backups')

  const [backupManagerVisible, setBackupManagerVisible] = useState(false)

  const { theme } = useTheme()
  const { t, i18n } = useTranslation()

  const { openSmartMiniApp } = useMiniAppPopup()

  const s3Sync = useBackupSyncState('s3')
  const retentionSettingsDisabled = !s3Endpoint || !s3AccessKeyId || !s3SecretAccessKey
  const backupConfigMissing = retentionSettingsDisabled || !s3Region || !s3Bucket
  const autoSyncDisabled = backupConfigMissing && !s3AutoSync

  const onSyncIntervalChange = async (value: number) => {
    await setS3SyncInterval(value)
    if (value === 0) {
      await setS3AutoSync(false)
    } else {
      await setS3AutoSync(true)
    }
  }

  const handleTitleClick = () => {
    openSmartMiniApp({
      appId: 's3-help',
      name: 'S3 Compatible Storage Help',
      url: `${i18n.language.startsWith('zh') ? 'https://cherryai.com.cn/docs/zh-cn' : 'https://cherryai.com/docs/en'}/pre-basic/data-settings/s3-compatible/`,
      logo: AppLogo
    })
  }

  const onMaxBackupsChange = (value: number) => {
    void setS3MaxBackups(value)
  }

  const renderSyncStatus = () => {
    if (!s3Endpoint) return null

    if (!s3Sync?.lastSyncTime && !s3Sync?.syncing && !s3Sync?.lastSyncError) {
      return <span style={{ color: SYNC_STATUS_COLOR }}>{t('settings.data.s3.syncStatus.noSync')}</span>
    }

    return (
      <RowFlex className="items-center gap-1.25">
        {s3Sync?.syncing && <RefreshCw className="animate-spin" size={14} />}
        {!s3Sync?.syncing && s3Sync?.lastSyncError && (
          <WarnTooltip
            content={t('settings.data.s3.syncStatus.error', { message: s3Sync.lastSyncError })}
            iconProps={{ style: { color: 'var(--error)' } }}
          />
        )}
        {s3Sync?.lastSyncTime && (
          <span style={{ color: SYNC_STATUS_COLOR }}>
            {t('settings.data.s3.syncStatus.lastSync', { time: dayjs(s3Sync.lastSyncTime).format('HH:mm:ss') })}
          </span>
        )}
      </RowFlex>
    )
  }

  const { isModalVisible, handleBackup, handleCancel, backuping, customFileName, setCustomFileName, showBackupModal } =
    useS3BackupModal()

  const showBackupManager = () => {
    setBackupManagerVisible(true)
  }

  const closeBackupManager = () => {
    setBackupManagerVisible(false)
  }

  return (
    <>
      <SettingsPageHeader
        className="mb-5"
        title={
          <>
            {t('settings.data.s3.title.label')}
            <HelpTooltip
              content={
                <div className="space-y-2">
                  <p>{t('settings.data.s3.title.help')}</p>
                  <p>{t('settings.data.s3.title.tooltip')}</p>
                </div>
              }
              ariaLabel={t('settings.data.s3.title.tooltip')}
              onClick={handleTitleClick}
            />
          </>
        }
      />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.connection.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-endpoint" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.s3.endpoint.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.s3.endpoint.label')}
            placeholder={t('settings.data.s3.endpoint.placeholder')}
            value={s3Endpoint}
            onChange={(e) => setS3Endpoint(e.target.value)}
            className={dataSettingsInputClassName}
            type="url"
            onBlur={(e) => setS3Endpoint(e.target.value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-region" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.s3.region.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.s3.region.label')}
            placeholder={t('settings.data.s3.region.placeholder')}
            value={s3Region}
            onChange={(e) => setS3Region(e.target.value)}
            className={dataSettingsInputClassName}
            onBlur={(e) => setS3Region(e.target.value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-bucket" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.s3.bucket.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.s3.bucket.label')}
            placeholder={t('settings.data.s3.bucket.placeholder')}
            value={s3Bucket}
            onChange={(e) => setS3Bucket(e.target.value)}
            className={dataSettingsInputClassName}
            onBlur={(e) => setS3Bucket(e.target.value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-access-key" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.s3.accessKeyId.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.s3.accessKeyId.label')}
            placeholder={t('settings.data.s3.accessKeyId.placeholder')}
            value={s3AccessKeyId}
            onChange={(e) => setS3AccessKeyId(e.target.value)}
            className={dataSettingsInputClassName}
            onBlur={(e) => setS3AccessKeyId(e.target.value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle>{t('settings.data.s3.secretAccessKey.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.s3.secretAccessKey.label')}
            type="password"
            placeholder={t('settings.data.s3.secretAccessKey.placeholder')}
            value={s3SecretAccessKey}
            onChange={(e) => setS3SecretAccessKey(e.target.value)}
            className={dataSettingsInputClassName}
            onBlur={(e) => setS3SecretAccessKey(e.target.value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.backup.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle>{t('settings.data.s3.root.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.s3.root.label')}
            placeholder={t('settings.data.s3.root.placeholder')}
            value={s3Root}
            onChange={(e) => setS3Root(e.target.value)}
            className={dataSettingsInputClassName}
            onBlur={(e) => setS3Root(e.target.value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={cn(backupConfigMissing && 'text-foreground-disabled')}>
            {t('settings.data.s3.backup.operation')}
          </SettingRowTitle>
          <RowFlex className={dataSettingsActionsClassName}>
            <Button
              className="h-8"
              onClick={showBackupModal}
              variant="outline"
              disabled={backuping || backupConfigMissing}>
              <Save size={14} />
              {t('settings.general.backup.button')}
            </Button>
            <Button className="h-8" onClick={showBackupManager} variant="outline" disabled={backupConfigMissing}>
              <FolderOpen size={14} />
              {t('settings.data.s3.backup.manager.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-auto-sync" className="scroll-mt-6">
          <SettingRowTitle className={cn(autoSyncDisabled && 'text-foreground-disabled')}>
            {t('settings.data.s3.autoSync.label')}
          </SettingRowTitle>
          <DataSettingsSelect
            label={t('settings.data.s3.autoSync.label')}
            value={s3SyncInterval}
            onChange={onSyncIntervalChange}
            disabled={autoSyncDisabled}
            options={[
              { label: t('settings.data.s3.autoSync.off'), value: 0 },
              { label: t('settings.data.s3.autoSync.minute', { count: 1 }), value: 1 },
              { label: t('settings.data.s3.autoSync.minute', { count: 5 }), value: 5 },
              { label: t('settings.data.s3.autoSync.minute', { count: 15 }), value: 15 },
              { label: t('settings.data.s3.autoSync.minute', { count: 30 }), value: 30 },
              { label: t('settings.data.s3.autoSync.hour', { count: 1 }), value: 60 },
              { label: t('settings.data.s3.autoSync.hour', { count: 2 }), value: 120 },
              { label: t('settings.data.s3.autoSync.hour', { count: 6 }), value: 360 },
              { label: t('settings.data.s3.autoSync.hour', { count: 12 }), value: 720 },
              { label: t('settings.data.s3.autoSync.hour', { count: 24 }), value: 1440 }
            ].map((option) => ({ ...option, disabled: backupConfigMissing && option.value !== 0 }))}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-max-backups" className="scroll-mt-6">
          <SettingRowTitle className={cn(retentionSettingsDisabled && 'text-foreground-disabled')}>
            {t('settings.data.s3.maxBackups.label')}
          </SettingRowTitle>
          <DataSettingsSelect
            label={t('settings.data.s3.maxBackups.label')}
            value={s3MaxBackups}
            onChange={onMaxBackupsChange}
            disabled={retentionSettingsDisabled}
            options={[
              { label: t('settings.data.s3.maxBackups.unlimited'), value: 0 },
              { label: '1', value: 1 },
              { label: '3', value: 3 },
              { label: '5', value: 5 },
              { label: '10', value: 10 },
              { label: '20', value: 20 },
              { label: '50', value: 50 }
            ]}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.backup.skip_file_data_title')}{' '}
            <HelpTooltip content={t('settings.data.backup.skip_file_data_help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            aria-label={t('settings.data.backup.skip_file_data_title')}
            checked={s3SkipBackupFile}
            onCheckedChange={(value) => void setS3SkipBackupFile(value)}
          />
        </SettingRow>
        {s3Endpoint && s3SyncInterval > 0 && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.data.s3.syncStatus.label')}</SettingRowTitle>
              {renderSyncStatus()}
            </SettingRow>
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <S3BackupModal
        isModalVisible={isModalVisible}
        handleBackup={handleBackup}
        handleCancel={handleCancel}
        backuping={backuping}
        customFileName={customFileName}
        setCustomFileName={setCustomFileName}
      />
      <S3BackupManager
        visible={backupManagerVisible}
        onClose={closeBackupManager}
        s3Config={{
          endpoint: s3Endpoint,
          region: s3Region,
          bucket: s3Bucket,
          accessKeyId: s3AccessKeyId,
          secretAccessKey: s3SecretAccessKey,
          root: s3Root
        }}
      />
    </>
  )
}

export default S3Settings
