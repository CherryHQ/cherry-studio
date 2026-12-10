import { readFile, rm } from 'node:fs/promises'

import { safeStorage } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { atomicWriteFile } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { KeyedMutex } from '@shared/utils/async'

import { MatrixClientError } from './matrixErrors'

const credentialSchema = z.strictObject({
  accessToken: z.string().min(1),
  homeserverUrl: z.string().min(1),
  userId: z.string().min(1),
  deviceId: z.string().min(1).optional(),
  ownedSession: z.boolean()
})

export type MatrixSealedCredential = z.infer<typeof credentialSchema>

export const matrixCredentialLock = new KeyedMutex()

function credentialPath(channelId: string) {
  return AbsoluteFilePathSchema.parse(application.getPath('feature.agents.channels', `matrix_cred_${channelId}.enc`))
}

function requireSafeStorage(): void {
  if (
    !safeStorage.isEncryptionAvailable() ||
    (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
  ) {
    throw new MatrixClientError('MATRIX_SECURE_STORAGE_UNAVAILABLE')
  }
}

async function readSealed(channelId: string): Promise<Buffer | null> {
  try {
    return await readFile(credentialPath(channelId))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new MatrixClientError('MATRIX_SECURE_STORAGE_UNAVAILABLE')
  }
}

function openCredential(sealed: Buffer): MatrixSealedCredential {
  return credentialSchema.parse(JSON.parse(safeStorage.decryptString(sealed)))
}

async function read(channelId: string): Promise<{ credential: MatrixSealedCredential; sealed: Buffer } | null> {
  const sealed = await readSealed(channelId)
  if (!sealed) return null
  try {
    requireSafeStorage()
    return { credential: openCredential(sealed), sealed }
  } catch {
    throw new MatrixClientError('MATRIX_SECURE_STORAGE_UNAVAILABLE')
  }
}

async function load(
  channelId: string,
  expected: { homeserverUrl: string; userId?: string }
): Promise<MatrixSealedCredential> {
  const stored = await read(channelId)
  if (
    !stored ||
    stored.credential.homeserverUrl !== expected.homeserverUrl ||
    stored.credential.userId !== expected.userId
  ) {
    throw new MatrixClientError('MATRIX_AUTH_FAILED')
  }
  if (!stored.credential.ownedSession && !stored.credential.deviceId) {
    throw new MatrixClientError('MATRIX_DEVICE_ID_MISSING')
  }
  return stored.credential
}

async function write(channelId: string, sealed: Buffer): Promise<void> {
  try {
    await atomicWriteFile(credentialPath(channelId), sealed, { mode: 0o600 })
  } catch {
    throw new MatrixClientError('MATRIX_SECURE_STORAGE_UNAVAILABLE')
  }
}

async function save(channelId: string, credential: MatrixSealedCredential) {
  requireSafeStorage()
  const previousSealed = await readSealed(channelId)
  let previousCredential: MatrixSealedCredential | null = null
  if (previousSealed) {
    try {
      previousCredential = openCredential(previousSealed)
    } catch {
      // Keep unreadable bytes for rollback if the database update fails.
    }
  }
  let sealed: Buffer
  try {
    sealed = safeStorage.encryptString(JSON.stringify(credential))
  } catch {
    throw new MatrixClientError('MATRIX_SECURE_STORAGE_UNAVAILABLE')
  }
  await write(channelId, sealed)
  return previousSealed ? { sealed: previousSealed, credential: previousCredential } : null
}

async function remove(channelId: string): Promise<void> {
  await rm(credentialPath(channelId), { force: true })
}

export const matrixCredentialStore = { requireSafeStorage, read, load, save, restore: write, remove }
