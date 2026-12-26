import { application } from '@application'
import type { S3Config, WebDavConfig } from '@shared/types/backup'
import { NUTSTORE_HOST } from '@shared/utils/nutstore'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'
import { isVaultRef } from '@shared/utils/vault'

import { getSavedNutstoreAccount } from './nutstore/NutstoreService'

function isPlaceholder(value: string | undefined): boolean {
  return !!value && (value.startsWith(MASKED_VAULT_SECRET) || isVaultRef(value))
}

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

export function webDavConnectionDraft(draft: WebDavConfig): WebDavConfig {
  const vault = application.getExisting('VaultService')
  if (vault?.isLocked) vault.assertWritable()
  if (draft.webdavPass && !isPlaceholder(draft.webdavPass)) return draft
  const prefs = application.get('PreferenceService')
  if (
    draft.webdavHost !== prefs.get('data.backup.webdav.host') ||
    (draft.webdavUser ?? '') !== prefs.get('data.backup.webdav.user')
  )
    throw new Error('Enter the password for the new WebDAV target')
  return { ...draft, webdavPass: prefs.get('data.backup.webdav.pass') }
}

export function s3ConnectionDraft(draft: S3Config): S3Config {
  const vault = application.getExisting('VaultService')
  if (vault?.isLocked) vault.assertWritable()
  if (isPlaceholder(draft.accessKeyId)) throw new Error('Enter the S3 access key ID for the connection test')
  if (draft.secretAccessKey && !isPlaceholder(draft.secretAccessKey)) return draft
  const prefs = application.get('PreferenceService')
  if (
    draft.endpoint !== prefs.get('data.backup.s3.endpoint') ||
    draft.region !== prefs.get('data.backup.s3.region') ||
    draft.bucket !== prefs.get('data.backup.s3.bucket') ||
    draft.accessKeyId !== prefs.get('data.backup.s3.access_key_id')
  )
    throw new Error('Enter the secret access key for the new S3 target')
  return { ...draft, secretAccessKey: prefs.get('data.backup.s3.secret_access_key') }
}
