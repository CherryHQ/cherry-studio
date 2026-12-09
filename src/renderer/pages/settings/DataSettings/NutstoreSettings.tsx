import dayjs from 'dayjs'
import { Check, ArrowUpRight, FolderOpen, Loader2, RefreshCw } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type FileStat } from 'webdav'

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
import { useNutstoreSso } from '@renderer/hooks/useNutstoreSso'
import { useTheme } from '@renderer/hooks/useTheme'
import { useTimer } from '@renderer/hooks/useTimer'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import {
  backupToNutstore,
  checkConnection,
  createDirectory,
  restoreFromNutstore
} from '@renderer/services/NutstoreService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import { DataSettingsSelect } from './DataSettingsSelect'
import {
  dataSettingsFirstGroupClassName,
  dataSettingsActionsClassName,
  dataSettingsFieldActionsClassName,
  dataSettingsInlineInputClassName
} from './dataSettingsStyles'
import NutstorePathPopup from './NutstorePathPopup'

const SYNC_STATUS_COLOR = 'var(--muted-foreground)'

const NutstoreSettings: FC = () => {
  const { theme } = useTheme()
  const { t } = useTranslation()
  const nutstoreSyncState = useBackupSyncState('nutstore')

  const [nutstoreAutoSync, setNutstoreAutoSync] = usePreference('data.backup.nutstore.auto_sync')
  const [nutstoreMaxBackups, setNutstoreMaxBackups] = usePreference('data.backup.nutstore.max_backups')
  const [nutstorePath, setNutstorePath] = usePreference('data.backup.nutstore.path')
  const [nutstoreSkipBackupFile, setNutstoreSkipBackupFile] = usePreference('data.backup.nutstore.skip_backup_file')
  const [nutstoreSyncInterval, setNutstoreSyncInterval] = usePreference('data.backup.nutstore.sync_interval')
  const [nutstoreToken, setNutstoreToken] = usePreference('data.backup.nutstore.token')

  const [nutstoreUsername, setNutstoreUsername] = useState<string | undefined>(undefined)
  const [nutstorePass, setNutstorePass] = useState<string | undefined>(undefined)
  // const [storagePath, setStoragePath] = useState<string | undefined>(nutstorePath)
  const [checkConnectionLoading, setCheckConnectionLoading] = useState(false)
  const [nsConnected, setNsConnected] = useState<boolean>(false)

  // const [syncInterval, setSyncInterval] = useState<number>(nutstoreSyncInterval)
  const [backupManagerVisible, setBackupManagerVisible] = useState(false)

  const nutstoreSsoHandler = useNutstoreSso()
  const { setTimeoutTimer } = useTimer()

  const handleClickNutstoreSSO = useCallback(async () => {
    const ssoUrl = await window.api.nutstore.getSSOUrl()
    void openExternalWebsite(ssoUrl)
    const nutstoreToken = await nutstoreSsoHandler()

    if (!nutstoreToken) {
      toast.error(t('settings.data.nutstore.login.failed'))
      return
    }

    void setNutstoreToken(nutstoreToken)
  }, [nutstoreSsoHandler, setNutstoreToken, t])

  useEffect(() => {
    async function decryptTokenEffect() {
      if (nutstoreToken) {
        const decrypted = await window.api.nutstore.decryptToken(nutstoreToken)

        if (decrypted) {
          setNutstoreUsername(decrypted.username)
          setNutstorePass(decrypted.access_token)
          if (!nutstorePath) {
            void setNutstorePath('/cherry-studio')
            // setStoragePath('/cherry-studio')
          }
        }
      }
    }
    void decryptTokenEffect()
  }, [nutstoreToken, setNutstorePath, nutstorePath])

  const handleLayout = useCallback(async () => {
    const confirmedLogout = await popup.confirm({
      centered: true,
      title: t('settings.data.nutstore.logout.title'),
      content: t('settings.data.nutstore.logout.content')
    })
    if (confirmedLogout) {
      void setNutstoreToken('')
      void setNutstorePath('')
      await setNutstoreAutoSync(false)
      setNutstoreUsername('')
    }
  }, [setNutstorePath, setNutstoreToken, setNutstoreAutoSync, t])

  const handleCheckConnection = async () => {
    if (!nutstoreToken) return
    setCheckConnectionLoading(true)
    try {
      const isConnectedToNutstore = await checkConnection()

      toast[isConnectedToNutstore ? 'success' : 'error']({
        timeout: 2000,
        title: isConnectedToNutstore
          ? t('settings.data.nutstore.checkConnection.success')
          : t('settings.data.nutstore.checkConnection.fail')
      })

      setNsConnected(isConnectedToNutstore)

      setTimeoutTimer('handleCheckConnection', () => setNsConnected(false), 3000)
    } catch (error) {
      toast.error({ timeout: 2000, title: t('settings.data.nutstore.checkConnection.fail') })
      setNsConnected(false)
    } finally {
      setCheckConnectionLoading(false)
    }
  }

  const { isModalVisible, handleBackup, handleCancel, backuping, customFileName, setCustomFileName, showBackupModal } =
    useWebdavBackupModal({
      backupMethod: backupToNutstore
    })

  const onSyncIntervalChange = async (value: number) => {
    await setNutstoreSyncInterval(value)
    if (value === 0) {
      await setNutstoreAutoSync(false)
    } else {
      await setNutstoreAutoSync(true)
    }
  }

  const onMaxBackupsChange = (value: number) => {
    void setNutstoreMaxBackups(value)
  }

  const handleClickPathChange = async () => {
    if (!nutstoreToken) {
      return
    }

    const result = await window.api.nutstore.decryptToken(nutstoreToken)

    if (!result) {
      return
    }

    const targetPath = await NutstorePathPopup.show({
      ls: async (target: string) => {
        const { username, access_token } = result
        const token = window.btoa(`${username}:${access_token}`)
        const items = await window.api.nutstore.getDirectoryContents(token, target)
        return items.map(fileStatToStatModel)
      },
      mkdirs: async (path) => {
        await createDirectory(path)
      }
    })

    if (!targetPath) {
      return
    }

    void setNutstorePath(targetPath)
  }

  const renderSyncStatus = () => {
    if (!nutstoreToken) return null

    if (!nutstoreSyncState.lastSyncTime && !nutstoreSyncState.syncing && !nutstoreSyncState.lastSyncError) {
      return <span style={{ color: SYNC_STATUS_COLOR }}>{t('settings.data.webdav.noSync')}</span>
    }

    return (
      <RowFlex className="items-center gap-1.25">
        {nutstoreSyncState.syncing && <RefreshCw className="animate-spin" size={14} />}
        {!nutstoreSyncState.syncing && nutstoreSyncState.lastSyncError && (
          <WarnTooltip
            content={`${t('settings.data.webdav.syncError')}: ${nutstoreSyncState.lastSyncError}`}
            iconProps={{ style: { color: 'var(--error)' } }}
          />
        )}
        {nutstoreSyncState.lastSyncTime && (
          <span style={{ color: SYNC_STATUS_COLOR }}>
            {t('settings.data.webdav.lastSync')}: {dayjs(nutstoreSyncState.lastSyncTime).format('HH:mm:ss')}
          </span>
        )}
      </RowFlex>
    )
  }

  const isLogin = Boolean(nutstoreToken && nutstoreUsername)
  const disabledTitleClassName = isLogin ? undefined : 'text-foreground-disabled'

  const showBackupManager = () => {
    setBackupManagerVisible(true)
  }

  const closeBackupManager = () => {
    setBackupManagerVisible(false)
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.nutstore.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.connection.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle>
            {isLogin ? t('settings.data.nutstore.isLogin') : t('settings.data.nutstore.notLogin')}
          </SettingRowTitle>
          {isLogin ? (
            <RowFlex className={dataSettingsActionsClassName}>
              <Button
                className="relative h-8"
                variant="outline"
                aria-label={t('settings.data.nutstore.checkConnection.name')}
                onClick={handleCheckConnection}
                disabled={checkConnectionLoading}>
                <span className={cn((checkConnectionLoading || nsConnected) && 'invisible')}>
                  {t('settings.data.nutstore.checkConnection.name')}
                </span>
                {checkConnectionLoading ? (
                  <Loader2 className="absolute animate-spin" size={14} />
                ) : nsConnected ? (
                  <Check className="absolute" size={14} />
                ) : null}
              </Button>
              <Button className="h-8" variant="destructive" onClick={handleLayout}>
                {t('settings.data.nutstore.logout.button')}
              </Button>
            </RowFlex>
          ) : (
            <Button className="ml-auto h-8" onClick={handleClickNutstoreSSO} variant="outline">
              {t('settings.data.nutstore.login.button')}
              <ArrowUpRight size={13} />
            </Button>
          )}
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        {isLogin && (
          <>
            <SettingRow>
              <SettingRowTitle>{t('settings.data.nutstore.username')}</SettingRowTitle>
              <span className="ml-auto max-w-full break-all text-right text-foreground-tertiary">
                {nutstoreUsername}
              </span>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
          </>
        )}
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.backup.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={disabledTitleClassName}>{t('settings.data.nutstore.path.label')}</SettingRowTitle>
          <RowFlex className={dataSettingsFieldActionsClassName}>
            <Input
              aria-label={t('settings.data.nutstore.path.label')}
              placeholder={t('settings.data.nutstore.path.placeholder')}
              className={dataSettingsInlineInputClassName}
              value={nutstorePath}
              disabled={!isLogin}
              onChange={(e) => {
                void setNutstorePath(e.target.value)
              }}
            />
            <Button
              className="size-8"
              variant="outline"
              aria-label={t('settings.data.nutstore.pathSelector.title')}
              onClick={handleClickPathChange}
              size="icon"
              disabled={!isLogin}>
              <FolderOpen size={14} />
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={disabledTitleClassName}>{t('settings.general.backup.title')}</SettingRowTitle>
          <RowFlex className={dataSettingsActionsClassName}>
            <Button className="h-8" onClick={showBackupModal} disabled={!isLogin || backuping} variant="outline">
              {t('settings.general.backup.button')}
            </Button>
            <Button className="h-8" onClick={showBackupManager} disabled={!isLogin} variant="outline">
              {t('settings.general.restore.button')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={disabledTitleClassName}>
            {t('settings.data.webdav.autoSync.label')}
          </SettingRowTitle>
          <DataSettingsSelect
            label={t('settings.data.webdav.autoSync.label')}
            value={nutstoreSyncInterval}
            onChange={onSyncIntervalChange}
            disabled={!isLogin}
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
        {isLogin && nutstoreAutoSync && nutstoreSyncInterval > 0 && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.data.webdav.syncStatus')}</SettingRowTitle>
              {renderSyncStatus()}
            </SettingRow>
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={disabledTitleClassName}>{t('settings.data.webdav.maxBackups')}</SettingRowTitle>
          <DataSettingsSelect
            label={t('settings.data.webdav.maxBackups')}
            value={nutstoreMaxBackups}
            onChange={onMaxBackupsChange}
            disabled={!isLogin}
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
          <SettingRowTitle className={disabledTitleClassName}>
            {t('settings.data.backup.skip_file_data_title')}{' '}
            <HelpTooltip content={t('settings.data.backup.skip_file_data_help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            aria-label={t('settings.data.backup.skip_file_data_title')}
            disabled={!isLogin}
            checked={nutstoreSkipBackupFile}
            onCheckedChange={(value) => void setNutstoreSkipBackupFile(value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <WebdavBackupModal
        isModalVisible={isModalVisible}
        handleBackup={handleBackup}
        handleCancel={handleCancel}
        backuping={backuping}
        customFileName={customFileName}
        setCustomFileName={setCustomFileName}
        customLabels={{
          modalTitle: t('settings.data.nutstore.backup.modal.title'),
          filenamePlaceholder: t('settings.data.nutstore.backup.modal.filename.placeholder')
        }}
      />
      <WebdavBackupManager
        visible={backupManagerVisible}
        onClose={closeBackupManager}
        webdavConfig={{
          webdavHost: NUTSTORE_HOST,
          webdavUser: nutstoreUsername,
          webdavPass: nutstorePass,
          webdavPath: nutstorePath
        }}
        restoreMethod={restoreFromNutstore}
        customLabels={{
          restoreConfirmTitle: t('settings.data.nutstore.restore.confirm.title'),
          restoreConfirmContent: t('settings.data.nutstore.restore.confirm.content'),
          invalidConfigMessage: t('message.error.invalid.nutstore')
        }}
      />
    </>
  )
}

export interface StatModel {
  path: string
  basename: string
  isDir: boolean
  isDeleted: boolean
  mtime: number
  size: number
}

function fileStatToStatModel(from: FileStat): StatModel {
  return {
    path: from.filename,
    basename: from.basename,
    isDir: from.type === 'directory',
    isDeleted: false,
    mtime: new Date(from.lastmod).valueOf(),
    size: from.size
  }
}

export default NutstoreSettings
