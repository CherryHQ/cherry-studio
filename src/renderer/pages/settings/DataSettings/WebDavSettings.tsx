import dayjs from 'dayjs'
import { FolderOpen, RefreshCw, Save } from 'lucide-react'
import type { FC } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, RowFlex, Switch, WarnTooltip, HelpTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { WebdavBackupManager } from '@renderer/components/WebdavBackupManager'
import { useWebdavBackupModal, WebdavBackupModal } from '@renderer/components/WebdavModals'
import { useBackupSyncState } from '@renderer/hooks/useBackupSyncState'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

import { DataSettingsSelect } from './DataSettingsSelect'
import {
  dataSettingsFirstGroupClassName,
  dataSettingsActionsClassName,
  dataSettingsInputClassName
} from './dataSettingsStyles'

const SYNC_STATUS_COLOR = 'var(--muted-foreground)'

const WebDavSettings: FC = () => {
  const [, setWebdavAutoSync] = usePreference('data.backup.webdav.auto_sync')
  const [webdavAllowSelfSignedTls, setWebdavAllowSelfSignedTls] = usePreference(
    'data.backup.webdav.allow_self_signed_tls'
  )
  const [webdavDisableStream, setWebdavDisableStream] = usePreference('data.backup.webdav.disable_stream')
  const [webdavHost, setWebdavHost] = usePreference('data.backup.webdav.host')
  const [webdavMaxBackups, setWebdavMaxBackups] = usePreference('data.backup.webdav.max_backups')
  const [webdavPass, setWebdavPass] = usePreference('data.backup.webdav.pass')
  const [webdavPath, setWebdavPath] = usePreference('data.backup.webdav.path')
  const [webdavSkipBackupFile, setWebdavSkipBackupFile] = usePreference('data.backup.webdav.skip_backup_file')
  const [webdavSyncInterval, setWebdavSyncInterval] = usePreference('data.backup.webdav.sync_interval')
  const [webdavUser, setWebdavUser] = usePreference('data.backup.webdav.user')

  const [backupManagerVisible, setBackupManagerVisible] = useState(false)

  const { theme } = useTheme()

  const { t } = useTranslation()

  const webdavSync = useBackupSyncState('webdav')
  const backupDisabled = !webdavHost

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
        {!webdavSync.syncing && webdavSync.lastSyncError && (
          <WarnTooltip
            content={`${t('settings.data.webdav.syncError')}: ${webdavSync.lastSyncError}`}
            iconProps={{ color: 'var(--error)' }}
          />
        )}
        {webdavSync.lastSyncTime && (
          <span style={{ color: SYNC_STATUS_COLOR }}>
            {t('settings.data.webdav.lastSync')}: {dayjs(webdavSync.lastSyncTime).format('HH:mm:ss')}
          </span>
        )}
      </RowFlex>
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
            value={webdavHost}
            onChange={(e) => setWebdavHost(e.target.value)}
            className={dataSettingsInputClassName}
            type="url"
            onBlur={() => setWebdavHost(webdavHost || '')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-webdav-user" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.webdav.user')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.webdav.user')}
            placeholder={t('settings.data.webdav.user')}
            value={webdavUser}
            onChange={(e) => setWebdavUser(e.target.value)}
            className={dataSettingsInputClassName}
            onBlur={() => setWebdavUser(webdavUser || '')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-webdav-password" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.webdav.password')}</SettingRowTitle>
          <Input
            aria-label={t('settings.data.webdav.password')}
            type="password"
            placeholder={t('settings.data.webdav.password')}
            value={webdavPass}
            onChange={(e) => setWebdavPass(e.target.value)}
            className={dataSettingsInputClassName}
            onBlur={() => setWebdavPass(webdavPass || '')}
          />
        </SettingRow>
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
        <SettingRow>
          <SettingRowTitle className={cn(backupDisabled && 'text-foreground-disabled')}>
            {t('settings.data.webdav.autoSync.label')}
          </SettingRowTitle>
          <DataSettingsSelect
            label={t('settings.data.webdav.autoSync.label')}
            value={webdavSyncInterval}
            onChange={onSyncIntervalChange}
            disabled={backupDisabled}
            options={[
              { label: t('settings.data.webdav.autoSync.off'), value: 0 },
              { label: t('settings.data.webdav.minute_interval', { count: 1 }), value: 1 },
              { label: t('settings.data.webdav.minute_interval', { count: 5 }), value: 5 },
              { label: t('settings.data.webdav.minute_interval', { count: 15 }), value: 15 },
              { label: t('settings.data.webdav.minute_interval', { count: 30 }), value: 30 },
              { label: t('settings.data.webdav.hour_interval', { count: 1 }), value: 60 },
              { label: t('settings.data.webdav.hour_interval', { count: 2 }), value: 120 },
              { label: t('settings.data.webdav.hour_interval', { count: 6 }), value: 360 },
              { label: t('settings.data.webdav.hour_interval', { count: 12 }), value: 720 },
              { label: t('settings.data.webdav.hour_interval', { count: 24 }), value: 1440 }
            ]}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={cn(backupDisabled && 'text-foreground-disabled')}>
            {t('settings.data.webdav.maxBackups')}
          </SettingRowTitle>
          <DataSettingsSelect
            label={t('settings.data.webdav.maxBackups')}
            value={webdavMaxBackups}
            onChange={onMaxBackupsChange}
            disabled={backupDisabled}
            options={[
              { label: t('settings.data.local.maxBackups.unlimited'), value: 0 },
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
            checked={webdavSkipBackupFile}
            onCheckedChange={(value) => void setWebdavSkipBackupFile(value)}
          />
        </SettingRow>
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
