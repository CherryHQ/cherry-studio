import dayjs from 'dayjs'
import { FolderOpen, RefreshCw, Save } from 'lucide-react'
import type { FC } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Input, RowFlex } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import AppLogo from '@renderer/assets/images/logo.png'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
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
import { VaultSecretInput } from '@renderer/components/vault/VaultSecretInput'
import { useBackupSyncState } from '@renderer/hooks/useBackupSyncState'
import { useMiniAppPopup } from '@renderer/hooks/useMiniAppPopup'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'
import { preferenceAddress } from '@renderer/utils/vaultCredentials'

import { BackupIntervalRow, BackupRetentionRow, BackupSyncStartRow, CompactBackupRow } from './BackupSettingsRows'
import {
  dataSettingsActionsClassName,
  dataSettingsFirstGroupClassName,
  dataSettingsInputClassName
} from './dataSettingsStyles'
import { useBackupDraft } from './useBackupDraft'

const SYNC_STATUS_COLOR = 'var(--muted-foreground)'

const S3Settings: FC = () => {
  const [s3AutoSync, setS3AutoSync] = usePreference('data.backup.s3.auto_sync')
  const [s3Endpoint] = usePreference('data.backup.s3.endpoint')
  const [s3Region] = usePreference('data.backup.s3.region')
  const [s3Bucket] = usePreference('data.backup.s3.bucket')
  const [s3AccessKeyId] = usePreference('data.backup.s3.access_key_id')
  const [s3SecretAccessKey] = usePreference('data.backup.s3.secret_access_key')
  const [s3Root, setS3Root] = usePreference('data.backup.s3.root')
  const [s3SkipBackupFile, setS3SkipBackupFile] = usePreference('data.backup.s3.skip_backup_file')
  const [s3SyncInterval, setS3SyncInterval] = usePreference('data.backup.s3.sync_interval')
  const [s3SyncStart, setS3SyncStart] = usePreference('data.backup.s3.sync_start')
  const [s3MaxBackups, setS3MaxBackups] = usePreference('data.backup.s3.max_backups')

  const { draft, change, save, saving, dirty } = useBackupDraft()
  const [backupManagerVisible, setBackupManagerVisible] = useState(false)

  const { theme } = useTheme()
  const { t, i18n } = useTranslation()

  const { openSmartMiniApp } = useMiniAppPopup()

  const s3Sync = useBackupSyncState('s3')
  const s3SyncErrorReason = s3Sync?.lastSyncError
  const retentionSettingsDisabled = !s3Endpoint || !s3AccessKeyId || !s3SecretAccessKey
  const backupConfigMissing = dirty || retentionSettingsDisabled || !s3Region || !s3Bucket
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
        {s3Sync?.lastSyncTime && (
          <span style={{ color: SYNC_STATUS_COLOR }}>
            {t('settings.data.s3.syncStatus.lastSync', { time: dayjs(s3Sync.lastSyncTime).format('HH:mm:ss') })}
          </span>
        )}
      </RowFlex>
    )
  }

  const renderSyncError = () => {
    if (!s3Endpoint || s3Sync?.syncing || !s3SyncErrorReason) return null

    return (
      <ErrorNotice
        variant="inline"
        className="mb-2"
        title={t('settings.data.s3.syncStatus.error')}
        detail={
          <ErrorDetailAction
            error={s3SyncErrorReason}
            message={t('settings.data.s3.syncStatus.error')}
            source="settings.data.s3"
            operation="backup.sync"
          />
        }
      />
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
            disabled={saving}
            value={draft['data.backup.s3.endpoint'] ?? s3Endpoint}
            onChange={(e) => change('data.backup.s3.endpoint', e.target.value)}
            className={dataSettingsInputClassName}
            type="url"
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-region" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.s3.region.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.s3.region.label')}
            placeholder={t('settings.data.s3.region.placeholder')}
            disabled={saving}
            value={draft['data.backup.s3.region'] ?? s3Region}
            onChange={(e) => change('data.backup.s3.region', e.target.value)}
            className={dataSettingsInputClassName}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-bucket" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.s3.bucket.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.s3.bucket.label')}
            placeholder={t('settings.data.s3.bucket.placeholder')}
            disabled={saving}
            value={draft['data.backup.s3.bucket'] ?? s3Bucket}
            onChange={(e) => change('data.backup.s3.bucket', e.target.value)}
            className={dataSettingsInputClassName}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-s3-access-key" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.s3.accessKeyId.label')}</SettingRowTitle>
          <VaultSecretInput
            disabled={saving}
            address={preferenceAddress('data.backup.s3.access_key_id')}
            saved={draft['data.backup.s3.access_key_id'] === null ? false : s3AccessKeyId}
            draftValue={draft['data.backup.s3.access_key_id'] ?? ''}
            onDraftChange={(value) => change('data.backup.s3.access_key_id', value)}
            onCommit={() => change('data.backup.s3.access_key_id', null)}
            label={t('settings.data.s3.accessKeyId.label')}
            className={dataSettingsInputClassName}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle>{t('settings.data.s3.secretAccessKey.label')}</SettingRowTitle>
          <VaultSecretInput
            disabled={saving}
            address={preferenceAddress('data.backup.s3.secret_access_key')}
            saved={draft['data.backup.s3.secret_access_key'] === null ? false : s3SecretAccessKey}
            draftValue={draft['data.backup.s3.secret_access_key'] ?? ''}
            onDraftChange={(value) => change('data.backup.s3.secret_access_key', value)}
            onCommit={() => change('data.backup.s3.secret_access_key', null)}
            label={t('settings.data.s3.secretAccessKey.label')}
            className={dataSettingsInputClassName}
          />
        </SettingRow>
        <div className="flex justify-end">
          <Button className="h-8" disabled={!dirty || saving} onClick={() => void save()}>
            {t('common.save')}
          </Button>
        </div>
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
        <BackupIntervalRow
          id="setting-data-s3-auto-sync"
          backend="s3"
          value={s3SyncInterval}
          onChange={onSyncIntervalChange}
          disabled={autoSyncDisabled}
          canEnable={!backupConfigMissing}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <BackupSyncStartRow
          id="setting-data-s3-sync-start"
          value={s3SyncStart}
          onChange={(value) => void setS3SyncStart(value)}
          disabled={autoSyncDisabled || s3SyncInterval === 0}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <BackupRetentionRow
          id="setting-data-s3-max-backups"
          backend="s3"
          value={s3MaxBackups}
          onChange={onMaxBackupsChange}
          disabled={retentionSettingsDisabled}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <CompactBackupRow checked={s3SkipBackupFile} onChange={(value) => void setS3SkipBackupFile(value)} />
        {s3Endpoint && s3SyncInterval > 0 && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.data.s3.syncStatus.label')}</SettingRowTitle>
              {renderSyncStatus()}
            </SettingRow>
            {renderSyncError()}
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
