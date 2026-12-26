import { handleGuarded } from '@main/core/security/guardedIpc'
import { savedS3Config, savedWebDavConfig } from '@main/services/backupCredentials'
import { runManualBackup } from '@main/services/backupNotifications'
import {
  listDirectory as searchListDirectory,
  listDirectoryEntries as searchListDirectoryEntries
} from '@main/services/file'
import { IpcChannel } from '@shared/IpcChannel'

import { fileStorage as fileManager } from './services/FileStorage'
import { legacyBackupManager as backupManager } from './services/LegacyBackupManager'

export async function registerIpc() {
  void backupManager.cleanupStaleTempArtifacts()

  // [v2] Removed: Redux persistor flush is no longer needed after v2 data refactoring
  // const powerService = application.get('PowerService')
  // powerService.registerShutdownHandler(() => {
  //   const mw = application.get('MainWindowService').getMainWindow()
  //   if (mw && !mw.isDestroyed()) {
  //     mw.webContents.send(IpcChannel.App_SaveData)
  //   }
  // })

  // MainWindow_Reload handler moved into MainWindowService.registerIpcHandlers.

  // // theme
  // handleGuarded(IpcChannel.App_SetTheme, (_, theme: ThemeMode) => {
  //   themeService.setTheme(theme)
  // })

  // Git Bash has no IPC: the Claude Code runtime resolves it in-process via
  // autoDiscoverGitBash() (ai/runtime/claudeCode/settingsBuilder.ts).

  // backup
  handleGuarded(IpcChannel.Backup_Backup, (event, fileName, destinationPath, slimBackup) =>
    runManualBackup(() => backupManager.backup(event, fileName, destinationPath, slimBackup))
  )
  handleGuarded(IpcChannel.Backup_Restore, backupManager.restore.bind(backupManager))
  handleGuarded(IpcChannel.Backup_BackupToWebdav, async (event, config) => {
    const { result, cleanupError } = await runManualBackup(async () =>
      backupManager.backupToWebdav(event, await savedWebDavConfig(config))
    )
    return { result, cleanupFailed: cleanupError !== null }
  })
  handleGuarded(IpcChannel.Backup_RestoreFromWebdav, async (event, config) =>
    backupManager.restoreFromWebdav(event, await savedWebDavConfig(config))
  )
  handleGuarded(IpcChannel.Backup_ListWebdavFiles, async (event, config) =>
    backupManager.listWebdavFiles(event, await savedWebDavConfig(config))
  )
  handleGuarded(IpcChannel.Backup_CheckConnection, backupManager.checkConnection.bind(backupManager))
  handleGuarded(IpcChannel.Backup_CreateDirectory, async (event, config, path, options) =>
    backupManager.createDirectory(event, await savedWebDavConfig(config), path, options)
  )
  handleGuarded(IpcChannel.Backup_DeleteWebdavFile, async (event, name, config) =>
    backupManager.deleteWebdavFile(event, name, await savedWebDavConfig(config))
  )
  handleGuarded(IpcChannel.Backup_BackupToLocalDir, async (event, fileName, config) => {
    const { result, cleanupError } = await runManualBackup(() =>
      backupManager.backupToLocalDir(event, fileName, config)
    )
    return { result, cleanupFailed: cleanupError !== null }
  })
  handleGuarded(IpcChannel.Backup_RestoreFromLocalBackup, backupManager.restoreFromLocalBackup.bind(backupManager))
  handleGuarded(IpcChannel.Backup_ListLocalBackupFiles, backupManager.listLocalBackupFiles.bind(backupManager))
  handleGuarded(IpcChannel.Backup_DeleteLocalBackupFile, backupManager.deleteLocalBackupFile.bind(backupManager))
  handleGuarded(IpcChannel.Backup_BackupToS3, async (event, config) => {
    const { result, cleanupError } = await runManualBackup(() =>
      backupManager.backupToS3(event, savedS3Config(config.fileName))
    )
    return { result, cleanupFailed: cleanupError !== null }
  })
  handleGuarded(IpcChannel.Backup_RestoreFromS3, (event, config) =>
    backupManager.restoreFromS3(event, savedS3Config(config.fileName))
  )
  handleGuarded(IpcChannel.Backup_ListS3Files, (event) => backupManager.listS3Files(event, savedS3Config()))
  handleGuarded(IpcChannel.Backup_DeleteS3File, (event, name) =>
    backupManager.deleteS3File(event, name, savedS3Config())
  )

  // file
  handleGuarded(IpcChannel.File_Open, fileManager.open.bind(fileManager))
  handleGuarded(IpcChannel.File_Save, fileManager.save.bind(fileManager))
  handleGuarded(IpcChannel.File_Select, fileManager.selectFile.bind(fileManager))
  handleGuarded(IpcChannel.File_DeleteExternalFile, fileManager.deleteExternalFile.bind(fileManager))
  handleGuarded(IpcChannel.File_DeleteExternalDir, fileManager.deleteExternalDir.bind(fileManager))
  handleGuarded(IpcChannel.File_Move, fileManager.moveFile.bind(fileManager))
  handleGuarded(IpcChannel.File_MoveDir, fileManager.moveDir.bind(fileManager))
  handleGuarded(IpcChannel.File_Rename, fileManager.renameFile.bind(fileManager))
  handleGuarded(IpcChannel.File_RenameDir, fileManager.renameDir.bind(fileManager))
  handleGuarded(IpcChannel.File_CreateTempFile, fileManager.createTempFile.bind(fileManager))
  handleGuarded(IpcChannel.File_Mkdir, fileManager.mkdir.bind(fileManager))
  handleGuarded(IpcChannel.File_Write, fileManager.writeFile.bind(fileManager))
  handleGuarded(IpcChannel.File_SaveImage, fileManager.saveImage.bind(fileManager))
  handleGuarded(IpcChannel.File_ListDirectory, (_e, dirPath, options) => searchListDirectory(dirPath, options))
  handleGuarded(IpcChannel.File_ListDirectoryEntries, (_e, dirPath, options) =>
    searchListDirectoryEntries(dirPath, options)
  )
  handleGuarded(IpcChannel.File_CheckFileName, fileManager.fileNameGuard.bind(fileManager))
  handleGuarded(IpcChannel.File_BatchUploadMarkdown, fileManager.batchUploadMarkdownFiles.bind(fileManager))

  // MainWindow_CrashRenderProcess handler moved into MainWindowService (dev-only).
}
