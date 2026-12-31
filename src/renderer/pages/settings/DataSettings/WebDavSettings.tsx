import dayjs from 'dayjs'
import { FolderOpen, RefreshCw, Save } from 'lucide-react'
import type { FC } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Input, RowFlex, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { VaultSecretInput } from '@renderer/components/vault/VaultSecretInput'
import { WebdavBackupManager } from '@renderer/components/WebdavBackupManager'
import { useWebdavBackupModal, WebdavBackupModal } from '@renderer/components/WebdavModals'
import { useBackupSyncState } from '@renderer/hooks/useBackupSyncState'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'
import { preferenceAddress } from '@renderer/utils/vaultCredentials'

import { BackupIntervalRow, BackupRetentionRow, BackupSyncStartRow, CompactBackupRow } from './BackupSettingsRows'
import {
  dataSettingsFirstGroupClassName,
  dataSettingsActionsClassName,
  dataSettingsInputClassName
} from './dataSettingsStyles'
import { useBackupDraft } from './useBackupDraft'

const SYNC_STATUS_COLOR = 'var(--muted-foreground)'

const WebDavSettings: FC = () => {
  const [, setWebdavAutoSync] = usePreference('data.backup.webdav.auto_sync')
  const [webdavAllowSelfSignedTls, setWebdavAllowSelfSignedTls] = usePreference(
    'data.backup.webdav.allow_self_signed_tls'
  )
  const [webdavDisableStream, setWebdavDisableStream] = usePreference('data.backup.webdav.disable_stream')
  const [webdavHost] = usePreference('data.backup.webdav.host')
  const [webdavMaxBackups, setWebdavMaxBackups] = usePreference('data.backup.webdav.max_backups')
  const [webdavPass] = usePreference('data.backup.webdav.pass')
  const [webdavPath, setWebdavPath] = usePreference('data.backup.webdav.path')
  const [webdavSkipBackupFile, setWebdavSkipBackupFile] = usePreference('data.backup.webdav.skip_backup_file')
  const [webdavSyncInterval, setWebdavSyncInterval] = usePreference('data.backup.webdav.sync_interval')
  const [webdavSyncStart, setWebdavSyncStart] = usePreference('data.backup.webdav.sync_start')
  const [webdavUser] = usePreference('data.backup.webdav.user')

  const { draft, change, save, saving, dirty } = useBackupDraft()
  const [backupManagerVisible, setBackupManagerVisible] = useState(false)

  const { theme } = useTheme()

  const { t } = useTranslation()

  const webdavSync = useBackupSyncState('webdav')
  const backupDisabled = dirty || !webdavHost

  const onSyncIntervalChange = async (value: number) => {
    await setWebdavSyncInterval(value)
    if (value === 0) {
      await setWebdavAutoSync(false)
    } else {
      await setWebdavAutoSync(true)
    }
  }

  const onMaxBackupsChange = (value: number) => {
    void setWebdavMaxBackups(value)
  }

  const onDisableStreamChange = (value: boolean) => {
    void setWebdavDisableStream(value)
  }

  const renderSyncStatus = () => {
    if (!webdavHost) return null

    if (!webdavSync.lastSyncTime && !webdavSync.syncing && !webdavSync.lastSyncError) {
      return <span style={{ color: SYNC_STATUS_COLOR }}>{t('settings.data.webdav.noSync')}</span>
    }

    return (
      <RowFlex className="items-center gap-1.25">
        {webdavSync.syncing && <RefreshCw className="animate-spin" size={14} />}
        {webdavSync.lastSyncTime && (
          <span style={{ color: SYNC_STATUS_COLOR }}>
            {t('settings.data.webdav.lastSync')}: {dayjs(webdavSync.lastSyncTime).format('HH:mm:ss')}
          </span>
        )}
      </RowFlex>
    )
  }

  const renderSyncError = () => {
    if (!webdavHost || webdavSync.syncing || !webdavSync.lastSyncError) return null

    // A failed cleanup still stored the backup, so it must not read as a failed backup.
    const summary =
      webdavSync.lastSyncOutcome === 'cleanup_failed'
        ? t('message.backup.cleanup_failed')
        : t('settings.data.webdav.syncError')

    return (
      <ErrorNotice
        variant="inline"
        className="mb-2"
        title={summary}
        detail={
          <ErrorDetailAction
            error={webdavSync.lastSyncCause ?? webdavSync.lastSyncError}
            message={summary}
            source="settings.data.webdav"
            operation="backup.sync"
          />
        }
      />
    )
  }

  const { isModalVisible, handleBackup, handleCancel, backuping, customFileName, setCustomFileName, showBackupModal } =
    useWebdavBackupModal()

  const showBackupManager = () => {
    setBackupManagerVisible(true)
  }

  const closeBackupManager = () => {
    setBackupManagerVisible(false)
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.webdav.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.connection.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-webdav-host" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.webdav.host.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.webdav.host.label')}
            placeholder={t('settings.data.webdav.host.placeholder')}
            disabled={saving}
            value={draft['data.backup.webdav.host'] ?? webdavHost}
            onChange={(e) => change('data.backup.webdav.host', e.target.value)}
            className={dataSettingsInputClassName}
            type="url"
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-webdav-user" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.webdav.user')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.webdav.user')}
            placeholder={t('settings.data.webdav.user')}
            disabled={saving}
            value={draft['data.backup.webdav.user'] ?? webdavUser}
            onChange={(e) => change('data.backup.webdav.user', e.target.value)}
            className={dataSettingsInputClassName}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-webdav-password" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.webdav.password')}</SettingRowTitle>
          <VaultSecretInput
            disabled={saving}
            address={preferenceAddress('data.backup.webdav.pass')}
            saved={draft['data.backup.webdav.pass'] === null ? false : webdavPass}
            draftValue={draft['data.backup.webdav.pass'] ?? ''}
            onDraftChange={(value) => change('data.backup.webdav.pass', value)}
            onCommit={() => change('data.backup.webdav.pass', null)}
            label={t('settings.data.webdav.password')}
            className={dataSettingsInputClassName}
          />
        </SettingRow>
        <div className="flex justify-end">
          <Button className="h-8" disabled={!dirty || saving} onClick={() => void save()}>
            {t('common.save')}
          </Button>
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.webdav.allowSelfSignedTls.title')}{' '}
            <HelpTooltip content={t('settings.data.webdav.allowSelfSignedTls.help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            aria-label={t('settings.data.webdav.allowSelfSignedTls.title')}
            checked={webdavAllowSelfSignedTls}
            onCheckedChange={(value) => void setWebdavAllowSelfSignedTls(value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.backup.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-webdav-path" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.webdav.path.label')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.webdav.path.label')}
            placeholder={t('settings.data.webdav.path.placeholder')}
            value={webdavPath}
            onChange={(e) => setWebdavPath(e.target.value)}
            className={dataSettingsInputClassName}
            onBlur={() => setWebdavPath(webdavPath || '')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={cn(backupDisabled && 'text-foreground-disabled')}>
            {t('settings.general.backup.title')}
          </SettingRowTitle>
          <RowFlex className={dataSettingsActionsClassName}>
            <Button className="h-8" onClick={showBackupModal} disabled={backuping || backupDisabled} variant="outline">
              <Save size={14} />
              {t('settings.general.backup.button')}
            </Button>
            <Button className="h-8" onClick={showBackupManager} disabled={backupDisabled} variant="outline">
              <FolderOpen size={14} />
              {t('settings.general.restore.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <BackupIntervalRow
          backend="webdav"
          value={webdavSyncInterval}
          onChange={onSyncIntervalChange}
          disabled={backupDisabled}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <BackupSyncStartRow
          value={webdavSyncStart}
          onChange={(value) => void setWebdavSyncStart(value)}
          disabled={backupDisabled || webdavSyncInterval === 0}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <BackupRetentionRow
          backend="webdav"
          value={webdavMaxBackups}
          onChange={onMaxBackupsChange}
          disabled={backupDisabled}
        />
        <SettingDivider className={settingsFlatDividerClassName} />
        <CompactBackupRow checked={webdavSkipBackupFile} onChange={(value) => void setWebdavSkipBackupFile(value)} />
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.webdav.disableStream.title')}{' '}
            <HelpTooltip content={t('settings.data.webdav.disableStream.help')} />
          </SettingRowTitle>
          <Switch className="ml-auto" checked={webdavDisableStream} onCheckedChange={onDisableStreamChange} />
        </SettingRow>
        {webdavHost && webdavSync && webdavSyncInterval > 0 && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.data.webdav.syncStatus')}</SettingRowTitle>
              {renderSyncStatus()}
            </SettingRow>
            {renderSyncError()}
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <WebdavBackupModal
        isModalVisible={isModalVisible}
        handleBackup={handleBackup}
        handleCancel={handleCancel}
        backuping={backuping}
        customFileName={customFileName}
        setCustomFileName={setCustomFileName}
      />
      <WebdavBackupManager
        visible={backupManagerVisible}
        onClose={closeBackupManager}
        tlsCertificateHint
        webdavConfig={{
          webdavHost,
          webdavUser,
          webdavPass,
          webdavPath,
          webdavDisableStream,
          allowSelfSignedTls: webdavAllowSelfSignedTls
        }}
      />
    </>
  )
}

export default WebDavSettings
