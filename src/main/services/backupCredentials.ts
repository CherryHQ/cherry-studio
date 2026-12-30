import { application } from '@application'
import type { S3Config, WebDavConfig } from '@shared/types/backup'
import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import { getSavedNutstoreAccount } from './nutstore/NutstoreService'

export async function savedWebDavConfig(input: Pick<WebDavConfig, 'webdavHost' | 'fileName'>): Promise<WebDavConfig> {
  const prefs = application.get('PreferenceService')
  if (input.webdavHost === NUTSTORE_HOST) {
    const account = await getSavedNutstoreAccount()
    if (!account) throw new Error('Nutstore credentials are unavailable')
    return {
      webdavHost: NUTSTORE_HOST,
      webdavUser: account.username,
      webdavPass: account.access_token,
      webdavPath: prefs.get('data.backup.nutstore.path'),
      maxBackups: prefs.get('data.backup.nutstore.max_backups'),
      skipBackupFile: prefs.get('data.backup.nutstore.skip_backup_file'),
      fileName: input.fileName
    }
  }
  return {
    webdavHost: prefs.get('data.backup.webdav.host'),
    webdavUser: prefs.get('data.backup.webdav.user'),
    webdavPass: prefs.get('data.backup.webdav.pass'),
    webdavPath: prefs.get('data.backup.webdav.path'),
    maxBackups: prefs.get('data.backup.webdav.max_backups'),
    skipBackupFile: prefs.get('data.backup.webdav.skip_backup_file'),
    disableStream: prefs.get('data.backup.webdav.disable_stream'),
    allowSelfSignedTls: prefs.get('data.backup.webdav.allow_self_signed_tls'),
    fileName: input.fileName
  }
}

export function savedS3Config(fileName?: string): S3Config {
  const prefs = application.get('PreferenceService')
  return {
    endpoint: prefs.get('data.backup.s3.endpoint'),
    region: prefs.get('data.backup.s3.region'),
    bucket: prefs.get('data.backup.s3.bucket'),
    accessKeyId: prefs.get('data.backup.s3.access_key_id'),
    secretAccessKey: prefs.get('data.backup.s3.secret_access_key'),
    root: prefs.get('data.backup.s3.root'),
    maxBackups: prefs.get('data.backup.s3.max_backups'),
    skipBackupFile: prefs.get('data.backup.s3.skip_backup_file'),
    autoSync: prefs.get('data.backup.s3.auto_sync'),
    syncInterval: prefs.get('data.backup.s3.sync_interval'),
    fileName
  }
}
