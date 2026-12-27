import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'

import { safeStorage } from 'electron'

import { application } from '@application'
import { createDeviceIdentity, deviceIdentityId } from '@cherrystudio/remote-transport'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { loggerService } from '@logger'

import { moveIdentityFile, syncIdentityDirectory } from './identityFiles'

const logger = loggerService.withContext('RemoteDeviceIdentity')

async function readIfExists(filename: string): Promise<Buffer | undefined> {
  try {
    return await readFile(filename)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function decodeIdentity(base64: string): Uint8Array {
  const bytes = Buffer.from(base64, 'base64')
  deviceIdentityId(bytes)
  return bytes
}

async function hasOsProtectedKeyStore(platform: NodeJS.Platform): Promise<boolean> {
  // Async availability only confirms encryptor initialization, which on Linux may use
  // Chromium's hardcoded POSIX fallback key rather than an OS-protected key store.
  if (platform === 'linux') {
    return safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend() !== 'basic_text'
  }
  return safeStorage.isAsyncEncryptionAvailable()
}

function identityPaths() {
  return {
    sealed: application.getPath('feature.remote_access.identity_file'),
    plain: application.getPath('feature.remote_access.plain_identity_file'),
    staged: application.getPath('feature.remote_access.staged_identity_file'),
    backup: application.getPath('feature.remote_access.identity_backup_file'),
    journal: application.getPath('feature.remote_access.identity_reset_file')
  }
}

function mayExist(file: string): boolean {
  try {
    statSync(file)
    return true
  } catch (error) {
    // Let the normal reader surface access errors as retry-only failures.
    return !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
  }
}

export function hasPendingIdentityReset(): boolean {
  return mayExist(application.getPath('feature.remote_access.identity_reset_file'))
}

export function hasDesktopIdentityState(): boolean {
  const paths = identityPaths()
  return (
    mayExist(paths.sealed) ||
    mayExist(paths.plain) ||
    mayExist(paths.journal) ||
    apiGatewayPairedDeviceService.activeRemoteGrants().length > 0
  )
}

type Paths = ReturnType<typeof identityPaths>
export type IdentitySnapshot = { digest: string; devices: number }

function snapshot(sealed: Buffer | undefined, plain: Buffer | undefined): IdentitySnapshot {
  const grants = apiGatewayPairedDeviceService.activeRemoteGrants()
  const digest = createHash('sha256')
    .update(JSON.stringify([sealed, plain, grants]))
    .digest('hex')
  return { digest, devices: grants.length }
}

function requireProtectedCiphertext(encrypted: Buffer) {
  // Chromium's async Linux provider can fall back to fixed-key v10 even after a successful sync probe.
  if (process.platform === 'linux' && !encrypted.subarray(0, 3).equals(Buffer.from('v11'))) {
    throw new Error('OS-protected encryption is unavailable')
  }
  return encrypted
}

async function publish(file: string, data: Buffer | string) {
  const temp = file + '.tmp'
  await rm(temp, { force: true })
  try {
    await writeFile(temp, data, { flag: 'wx', mode: 0o600, flush: true })
    await moveIdentityFile(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

async function verify(file: string, expected: string) {
  const { result } = await safeStorage.decryptStringAsync(requireProtectedCiphertext(await readFile(file)))
  const identity = decodeIdentity(result)
  if (deviceIdentityId(identity) !== expected) throw new Error('Remote identity verification failed')
  return identity
}

async function finishReset(paths: Paths, expected: string) {
  const staged = await readIfExists(paths.staged)
  await verify(staged ? paths.staged : paths.sealed, expected)
  // A prior rename may have succeeded without a successful flush. Re-establish the barrier on replay.
  await publish(paths.journal, expected)
  apiGatewayPairedDeviceService.revokeAllRemoteGrants()
  if (staged) await moveIdentityFile(paths.staged, paths.sealed)
  await rm(paths.plain, { force: true })
  const identity = await verify(paths.sealed, expected)
  // A stale journal must never revoke devices approved after a successful reset.
  await moveIdentityFile(paths.journal, paths.journal + '.tmp')
  await rm(paths.journal + '.tmp', { force: true })
  return identity
}

async function replaceIdentity(paths: Paths, confirmed: IdentitySnapshot, sealed?: Buffer) {
  const identity = await createDeviceIdentity()
  const expected = deviceIdentityId(identity)
  const encrypted = requireProtectedCiphertext(
    await safeStorage.encryptStringAsync(Buffer.from(identity).toString('base64'))
  )
  try {
    await publish(paths.staged, encrypted)
    await verify(paths.staged, expected)
    if (sealed) await publish(paths.backup, sealed)
    const current = snapshot(await readIfExists(paths.sealed), await readIfExists(paths.plain))
    if (current.digest !== confirmed.digest) throw new Error('Remote identity changed during recovery')
    return await finishReset(paths, expected)
  } catch (error) {
    if (!(await readIfExists(paths.journal))) await rm(paths.staged, { force: true })
    throw error
  }
}

type LoadOptions = {
  confirmed?: IdentitySnapshot
  onResetAvailable?: (snapshot: IdentitySnapshot) => void
}

/**
 * @quirk safe-storage-lazy-probe: Read existing identity files before probing safeStorage; use async safeStorage on macOS/Windows and reject Linux basic_text
 * @why Eagerly probing safeStorage blocks Electron's macOS main thread in SecItemAdd even for plaintext identities, while Linux async availability accepts insecure basic_text
 * @revisit Re-evaluate if Electron safeStorage avoids synchronous Keychain prompts and exposes secure Linux backend checks asynchronously
 */
export async function loadDesktopIdentity({ confirmed, onResetAvailable }: LoadOptions = {}): Promise<Uint8Array> {
  const paths = identityPaths()
  const journal = await readIfExists(paths.journal)
  if (journal) {
    if (!(await hasOsProtectedKeyStore(process.platform))) throw new Error('OS-protected key storage is unavailable')
    return finishReset(paths, journal.toString())
  }

  // Retirement can fail after rename. A leftover temp may also predate publication, so never replay it.
  const temp = paths.journal + '.tmp'
  if (mayExist(temp)) {
    await syncIdentityDirectory(temp)
    await rm(temp, { force: true })
  }

  const sealed = await readIfExists(paths.sealed)
  const plain = sealed ? undefined : await readIfExists(paths.plain)
  let base64 = plain?.toString()
  if (sealed) {
    if (!(await hasOsProtectedKeyStore(process.platform))) throw new Error('OS-protected key storage is unavailable')
    try {
      base64 = (await safeStorage.decryptStringAsync(sealed)).result
    } catch (error) {
      // Electron reports transient provider failures separately. Unknown failures stay retry-only.
      if (
        !(error instanceof Error) ||
        !error.message.includes('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync')
      )
        throw error
    }
  }
  if (base64 !== undefined) {
    try {
      return decodeIdentity(base64)
    } catch {
      // Decrypted but malformed key material also requires explicit confirmation.
    }
  }

  const current = snapshot(sealed, sealed ? await readIfExists(paths.plain) : plain)
  const secure = !!sealed || (await hasOsProtectedKeyStore(process.platform))
  if (sealed || plain || current.devices || confirmed) {
    if (secure && confirmed?.digest === current.digest) return replaceIdentity(paths, confirmed, sealed)
    if (secure && onResetAvailable) {
      // Check the async provider with non-secret data before offering a Linux reset.
      if (process.platform === 'linux') requireProtectedCiphertext(await safeStorage.encryptStringAsync('probe'))
      onResetAvailable(current)
    }
    throw new Error('Desktop identity is unreadable or missing')
  }

  const identity = await createDeviceIdentity()
  const encoded = Buffer.from(identity).toString('base64')
  if (secure) {
    await writeFile(paths.sealed, requireProtectedCiphertext(await safeStorage.encryptStringAsync(encoded)), {
      mode: 0o600,
      flag: 'wx'
    })
  } else {
    logger.warn('OS-protected key storage is unavailable; storing the remote identity unencrypted')
    await writeFile(paths.plain, encoded, { mode: 0o600, flag: 'wx' })
  }
  return identity
}
