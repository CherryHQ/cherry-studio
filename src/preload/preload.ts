import { electronAPI } from '@electron-toolkit/preload'
import type { OpenDialogOptions } from 'electron'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { CreateDirectoryOptions } from 'webdav'

import type { DataApiDataChangeEffect, DataRequest, DataResponse } from '@shared/data/api/types'
import type { CacheEntry, CacheSyncMessage } from '@shared/data/cache/cacheTypes'
import type {
  FileProcessorId,
  FileProcessorOptionEdit,
  UnifiedPreferenceKeyType,
  UnifiedPreferenceMultipleResultType,
  UnifiedPreferenceType
} from '@shared/data/preference/preferenceTypes'
import type { FileMetadata } from '@shared/data/types/legacyFile'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { IpcChannel } from '@shared/IpcChannel'
import type { BackupResult, LocalBackupConfig, S3Config, WebDavConfig } from '@shared/types/backup'
import type { DirectoryEntry, DirectoryListOptions } from '@shared/types/file'
import { resolveSafeExternalUrl } from '@shared/utils/externalUrlSafety'
import type { MarkdownNoteFallbackEncodingMap } from '@shared/utils/markdownNotes'

import { ipcApi } from './ipc'

// Custom APIs for renderer
const api = {
  backup: {
    restore: (path: string) => ipcRenderer.invoke(IpcChannel.Backup_Restore, path),
    // Direct backup methods (copy IndexedDB/LocalStorage directories directly)
    backup: (fileName: string, destinationPath: string, skipBackupFile?: boolean) =>
      ipcRenderer.invoke(IpcChannel.Backup_Backup, fileName, destinationPath, skipBackupFile),
    backupToWebdav: (webdavConfig: Pick<WebDavConfig, 'webdavHost' | 'fileName'>): Promise<BackupResult<boolean>> =>
      ipcRenderer.invoke(IpcChannel.Backup_BackupToWebdav, webdavConfig),
    restoreFromWebdav: (webdavConfig: Pick<WebDavConfig, 'webdavHost' | 'fileName'>) =>
      ipcRenderer.invoke(IpcChannel.Backup_RestoreFromWebdav, webdavConfig),
    listWebdavFiles: (webdavConfig: Pick<WebDavConfig, 'webdavHost' | 'fileName'>) =>
      ipcRenderer.invoke(IpcChannel.Backup_ListWebdavFiles, webdavConfig),
    createDirectory: (
      webdavConfig: Pick<WebDavConfig, 'webdavHost' | 'fileName'>,
      path: string,
      options?: CreateDirectoryOptions
    ) => ipcRenderer.invoke(IpcChannel.Backup_CreateDirectory, webdavConfig, path, options),
    deleteWebdavFile: (fileName: string, webdavConfig: Pick<WebDavConfig, 'webdavHost' | 'fileName'>) =>
      ipcRenderer.invoke(IpcChannel.Backup_DeleteWebdavFile, fileName, webdavConfig),
    backupToLocalDir: (fileName: string | undefined, localConfig: LocalBackupConfig): Promise<BackupResult<string>> =>
      ipcRenderer.invoke(IpcChannel.Backup_BackupToLocalDir, fileName, localConfig),
    restoreFromLocalBackup: (fileName: string, localBackupDir?: string) =>
      ipcRenderer.invoke(IpcChannel.Backup_RestoreFromLocalBackup, fileName, localBackupDir),
    listLocalBackupFiles: (localBackupDir?: string) =>
      ipcRenderer.invoke(IpcChannel.Backup_ListLocalBackupFiles, localBackupDir),
    deleteLocalBackupFile: (fileName: string, localBackupDir?: string) =>
      ipcRenderer.invoke(IpcChannel.Backup_DeleteLocalBackupFile, fileName, localBackupDir),
    backupToS3: (s3Config: Pick<S3Config, 'fileName'>): Promise<BackupResult<unknown>> =>
      ipcRenderer.invoke(IpcChannel.Backup_BackupToS3, s3Config),
    restoreFromS3: (s3Config: Pick<S3Config, 'fileName'>) =>
      ipcRenderer.invoke(IpcChannel.Backup_RestoreFromS3, s3Config),
    listS3Files: () => ipcRenderer.invoke(IpcChannel.Backup_ListS3Files),
    deleteS3File: (fileName: string) => ipcRenderer.invoke(IpcChannel.Backup_DeleteS3File, fileName)
  },
  file: {
    select: (options?: OpenDialogOptions): Promise<FileMetadata[] | null> =>
      ipcRenderer.invoke(IpcChannel.File_Select, options),
    deleteExternalFile: (filePath: string) => ipcRenderer.invoke(IpcChannel.File_DeleteExternalFile, filePath),
    deleteExternalDir: (dirPath: string) => ipcRenderer.invoke(IpcChannel.File_DeleteExternalDir, dirPath),
    move: (path: string, newPath: string) => ipcRenderer.invoke(IpcChannel.File_Move, path, newPath),
    moveDir: (dirPath: string, newDirPath: string) => ipcRenderer.invoke(IpcChannel.File_MoveDir, dirPath, newDirPath),
    rename: (path: string, newName: string) => ipcRenderer.invoke(IpcChannel.File_Rename, path, newName),
    renameDir: (dirPath: string, newName: string) => ipcRenderer.invoke(IpcChannel.File_RenameDir, dirPath, newName),
    createTempFile: (fileName: string): Promise<string> => ipcRenderer.invoke(IpcChannel.File_CreateTempFile, fileName),
    mkdir: (dirPath: string) => ipcRenderer.invoke(IpcChannel.File_Mkdir, dirPath),
    write: (filePath: string, data: Uint8Array | string) => ipcRenderer.invoke(IpcChannel.File_Write, filePath, data),
    open: (options?: OpenDialogOptions) => ipcRenderer.invoke(IpcChannel.File_Open, options),
    save: (path: string, content: string | NodeJS.ArrayBufferView, options?: any): Promise<string | null> =>
      ipcRenderer.invoke(IpcChannel.File_Save, path, content, options),
    saveImage: (name: string, data: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.File_SaveImage, name, data),
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
    listDirectory: (dirPath: string, options?: DirectoryListOptions) =>
      ipcRenderer.invoke(IpcChannel.File_ListDirectory, dirPath, options),
    listDirectoryEntries: (dirPath: string, options?: DirectoryListOptions): Promise<DirectoryEntry[]> =>
      ipcRenderer.invoke(IpcChannel.File_ListDirectoryEntries, dirPath, options),
    checkFileName: (dirPath: string, fileName: string, isFile: boolean) =>
      ipcRenderer.invoke(IpcChannel.File_CheckFileName, dirPath, fileName, isFile),
    // Legacy file-watcher bindings (`startFileWatcher` / `stopFileWatcher`
    // / `pauseFileWatcher` / `resumeFileWatcher` / `onFileChange`) and
    // `getDirectoryStructure` were removed alongside the Notes migration
    // to `DirectoryTreeBuilder` (see docs/dev/references/file/directory-tree.md).
    // mutations via `window.api.tree.onMutation` instead.
    batchUploadMarkdown: (
      filePaths: string[],
      targetPath: string,
      fallbackEncodings?: MarkdownNoteFallbackEncodingMap
    ) => ipcRenderer.invoke(IpcChannel.File_BatchUploadMarkdown, filePaths, targetPath, fallbackEncodings)
  },
  shell: {
    openExternal: async (url: string, options?: Electron.OpenExternalOptions): Promise<void> => {
      if (!resolveSafeExternalUrl(url)) throw new Error('Blocked openExternal for invalid URL')
      const result = await ipcApi.request('system.shell.open_external_website', { url, options })
      if (typeof result !== 'object' || result === null || !('ok' in result)) {
        throw new Error('Invalid IpcApi result')
      }
      if (result.ok === true && 'data' in result && result.data === undefined) return
      if (result.ok === false && 'error' in result) {
        const error = result.error
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          typeof error.code === 'string' &&
          'message' in error &&
          typeof error.message === 'string'
        ) {
          throw IpcError.fromJSON({
            code: error.code,
            message: error.message,
            data: 'data' in error ? error.data : undefined
          })
        }
      }
      throw new Error('Invalid IpcApi result')
    }
  },
  // CherryIN OAuth + Codex / Grok CLI OAuth migrated to IpcApi — see
  // `ipcApi.request('oauth.*' | 'cherryin.*')`.
  // BinaryManager tool manager was migrated to IpcApi — see `window.api.ipcApi` / `ipcApi.request('binary.*')`.
  // setDisableHardwareAcceleration: (isDisable: boolean) =>
  //   ipcRenderer.invoke(IpcChannel.App_SetDisableHardwareAcceleration, isDisable),
  // setUseSystemTitleBar: (isActive: boolean) => ipcRenderer.invoke(IpcChannel.App_SetUseSystemTitleBar, isActive),
  // CacheService related APIs
  cache: {
    // Broadcast sync message to other windows
    broadcastSync: (message: CacheSyncMessage): void => ipcRenderer.send(IpcChannel.Cache_Sync, message),

    // Listen for sync messages from other windows
    onSync: (callback: (message: CacheSyncMessage) => void) => {
      const listener = (_: any, message: CacheSyncMessage) => callback(message)
      ipcRenderer.on(IpcChannel.Cache_Sync, listener)
      return () => ipcRenderer.off(IpcChannel.Cache_Sync, listener)
    },

    // Get all shared cache entries from Main for initialization sync
    getAllShared: (): Promise<Record<string, CacheEntry>> => ipcRenderer.invoke(IpcChannel.Cache_GetAllShared)
  },

  // PreferenceService related APIs
  // DO NOT MODIFY THIS SECTION
  preference: {
    get: <K extends UnifiedPreferenceKeyType>(key: K): Promise<UnifiedPreferenceType[K]> =>
      ipcRenderer.invoke(IpcChannel.Preference_Get, key),
    set: <K extends UnifiedPreferenceKeyType>(
      key: K,
      value: UnifiedPreferenceType[K]
    ): Promise<UnifiedPreferenceType[K]> => ipcRenderer.invoke(IpcChannel.Preference_Set, key, value),
    resetFileProcessorOptions: (processorId: FileProcessorId): Promise<void> =>
      ipcRenderer.invoke(IpcChannel.Preference_ResetFileProcessorOptions, processorId),
    editFileProcessorOption: (processorId: FileProcessorId, edit: FileProcessorOptionEdit): Promise<void> =>
      ipcRenderer.invoke(IpcChannel.Preference_EditFileProcessorOption, processorId, edit),
    getMultipleRaw: <K extends UnifiedPreferenceKeyType>(keys: K[]): Promise<UnifiedPreferenceMultipleResultType<K>> =>
      ipcRenderer.invoke(IpcChannel.Preference_GetMultipleRaw, keys),
    setMultiple: (updates: Partial<UnifiedPreferenceType>): Promise<Partial<UnifiedPreferenceType>> =>
      ipcRenderer.invoke(IpcChannel.Preference_SetMultiple, updates),
    getAll: (): Promise<UnifiedPreferenceType> => ipcRenderer.invoke(IpcChannel.Preference_GetAll),
    subscribe: (keys: UnifiedPreferenceKeyType[]) => ipcRenderer.invoke(IpcChannel.Preference_Subscribe, keys),
    onChanged: (callback: (key: UnifiedPreferenceKeyType, value: any) => void) => {
      const listener = (_: any, key: UnifiedPreferenceKeyType, value: any) => callback(key, value)
      ipcRenderer.on(IpcChannel.Preference_Changed, listener)
      return () => ipcRenderer.off(IpcChannel.Preference_Changed, listener)
    }
  },
  // Data API related APIs
  dataApi: {
    request: (req: DataRequest): Promise<DataResponse<unknown>> => ipcRenderer.invoke(IpcChannel.DataApi_Request, req),
    // DataApi data change notifications: single fixed channel, main → all windows.
    onDataChanged: (callback: (effects: DataApiDataChangeEffect[]) => void) => {
      const listener = (_: any, effects: DataApiDataChangeEffect[]) => callback(effects)
      ipcRenderer.on(IpcChannel.DataApi_DataChanged, listener)
      return () => ipcRenderer.off(IpcChannel.DataApi_DataChanged, listener)
    }
  },
  // IpcApi RPC channel — generic forwarder; the typed facade lives in src/renderer/ipc
  ipcApi
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error('[Preload]Failed to expose APIs:', error as Error)
  }
} else {
  window.electron = electronAPI
  window.api = api
}

export type WindowApiType = typeof api
