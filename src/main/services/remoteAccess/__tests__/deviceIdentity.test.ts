import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', { spy: true })
const fault = vi.hoisted(() => ({ target: '' }))
vi.mock(import('../identityFiles'), async (original) => {
  const files = await original()
  return {
    ...files,
    moveIdentityFile: async (from: string, to: string) => {
      if (to === fault.target) throw new Error('Injected rename failure')
      if (to + '.open' === fault.target) vi.mocked(open).mockRejectedValueOnce(new Error('Directory unavailable'))
      await files.moveIdentityFile(from, to)
      if (to + '.flush' === fault.target) throw new Error('Injected flush failure')
    }
  }
})

const keyStore = vi.hoisted(() => ({
  available: true,
  syncAvailable: true,
  backend: 'gnome_libsecret',
  shouldReEncrypt: false
}))
const storage = vi.hoisted(() => ({
  isAsyncEncryptionAvailable: vi.fn<() => Promise<boolean>>(),
  encryptStringAsync: vi.fn<(value: string) => Promise<Buffer>>(),
  decryptStringAsync: vi.fn<(value: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>>(),
  getSelectedStorageBackend: () => keyStore.backend,
  isEncryptionAvailable: vi.fn(() => keyStore.syncAvailable),
  encryptString: vi.fn(() => {
    throw new Error('Forbidden synchronous encryption')
  }),
  decryptString: vi.fn(() => {
    throw new Error('Forbidden synchronous decryption')
  })
}))
vi.mock('electron', () => ({ safeStorage: storage }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

import { application } from '@application'
import { createDeviceIdentity, deviceIdentityId } from '@cherrystudio/remote-transport'
import { checkpointTruncateAssert } from '@data/db/restore/checkpoint'
import { apiGatewayPairedDeviceService as devices } from '@data/services/ApiGatewayPairedDeviceService'

import { type IdentitySnapshot, loadDesktopIdentity } from '../deviceIdentity'

const windows = process.platform === 'win32'
let dir: string
let expectedSyncProbeCalls: number
beforeEach(async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(windows ? 'win32' : 'darwin')
  expectedSyncProbeCalls = 0
  dir = await mkdtemp(path.join(tmpdir(), 'remote-identity-'))
  vi.mocked(application.getPath).mockImplementation((key: string) => {
    if (key === 'feature.remote_access.identity_file') return path.join(dir, 'remote-identity.enc')
    if (key === 'feature.remote_access.plain_identity_file') return path.join(dir, 'remote-identity.key')
    return path.join(dir, key)
  })
  keyStore.available = true
  keyStore.syncAvailable = true
  keyStore.backend = 'gnome_libsecret'
  keyStore.shouldReEncrypt = false
  vi.clearAllMocks()
  storage.isAsyncEncryptionAvailable.mockImplementation(async () => keyStore.available)
  storage.encryptStringAsync.mockImplementation(async (value) => Buffer.from(`sealed:${value}`))
  storage.decryptStringAsync.mockImplementation(async (value) => ({
    result: value.toString('utf8').replace(/^sealed:/, ''),
    shouldReEncrypt: keyStore.shouldReEncrypt
  }))
})
afterEach(async () => {
  fault.target = ''
  vi.mocked(open).mockReset()
  await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  expect(storage.isEncryptionAvailable).toHaveBeenCalledTimes(expectedSyncProbeCalls)
  expect(storage.encryptString).toHaveBeenCalledTimes(0)
  expect(storage.decryptString).toHaveBeenCalledTimes(0)
})

async function files() {
  return Object.fromEntries(
    await Promise.all(
      (await readdir(dir)).sort().map(async (name) => [name, await readFile(path.join(dir, name), 'utf8')])
    )
  )
}

describe('loadDesktopIdentity', () => {
  const dbh = setupTestDatabase({ wal: true })

  function approve(peerIdentity = 'phone') {
    return devices.approveRemote({
      name: 'Phone',
      platform: 'ios',
      peerIdentity,
      capabilities: ['configuration', 'agent']
    })
  }

  async function offer() {
    const onResetAvailable = vi.fn<(value: IdentitySnapshot) => void>()
    await expect(loadDesktopIdentity({ onResetAvailable })).rejects.toThrow()
    expect(onResetAvailable).toHaveBeenCalledOnce()
    return onResetAvailable.mock.calls[0][0]
  }

  it('requires a new confirmation if missing key material or active grants change', async () => {
    const { device, authorization } = approve()
    const confirmed = await offer()
    expect(confirmed.devices).toBe(1)
    expect(await files()).toEqual({})
    approve('tablet')
    await expect(loadDesktopIdentity({ confirmed })).rejects.toThrow()
    expect(await files()).toEqual({})
    const next = await offer()
    await writeFile(path.join(dir, 'remote-identity.enc'), 'damaged')
    await expect(loadDesktopIdentity({ confirmed: next })).rejects.toThrow()
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(authorization)
    expect(storage.encryptStringAsync).not.toHaveBeenCalled()
  })

  it('reuses a recovered key instead of acting on an old confirmation', async () => {
    const original = deviceIdentityId(await loadDesktopIdentity())
    const { device, authorization } = approve()
    storage.decryptStringAsync.mockRejectedValueOnce(
      new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.')
    )
    const confirmed = await offer()
    expect(deviceIdentityId(await loadDesktopIdentity({ confirmed }))).toBe(original)
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(authorization)
  })

  it.each(['staged_identity_file', 'identity_backup_file', 'identity_reset_file'])(
    'preserves the old state when publishing %s fails',
    async (target) => {
      const { device, authorization } = approve()
      await writeFile(path.join(dir, 'remote-identity.enc'), 'damaged')
      const confirmed = await offer()
      fault.target = path.join(dir, 'feature.remote_access.' + target)
      await expect(loadDesktopIdentity({ confirmed })).rejects.toThrow('Injected rename failure')
      const saved = await files()
      expect(saved['remote-identity.enc']).toBe('damaged')
      expect(saved['feature.remote_access.identity_reset_file']).toBeUndefined()
      expect(saved['feature.remote_access.staged_identity_file']).toBeUndefined()
      expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(authorization)
    }
  )

  it('waits for durable journal publication even if a failed flush left a visible journal', async () => {
    const { device, authorization } = approve()
    const confirmed = await offer()
    const journal = path.join(dir, 'feature.remote_access.identity_reset_file')
    fault.target = journal + '.flush'
    await expect(loadDesktopIdentity({ confirmed })).rejects.toThrow('Injected flush failure')
    const expected = await readFile(journal, 'utf8')
    await expect(loadDesktopIdentity()).rejects.toThrow('Injected flush failure')
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(authorization)
    fault.target = ''
    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(expected)
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toBeUndefined()
  })

  it.skipIf(windows)('keeps recovery closed until the journal retirement is durable on retry', async () => {
    const { device } = approve()
    const confirmed = await offer()
    const journal = path.join(dir, 'feature.remote_access.identity_reset_file')
    fault.target = journal + '.tmp.open'
    await expect(loadDesktopIdentity({ confirmed })).rejects.toThrow('Directory unavailable')
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toBeUndefined()
    await expect(stat(journal)).rejects.toMatchObject({ code: 'ENOENT' })
    const expected = await readFile(journal + '.tmp', 'utf8')

    vi.mocked(open).mockRejectedValueOnce(new Error('Directory still unavailable'))
    await expect(loadDesktopIdentity()).rejects.toThrow('Directory still unavailable')
    expect(await readFile(journal + '.tmp', 'utf8')).toBe(expected)

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(expected)
    await expect(stat(journal + '.tmp')).rejects.toMatchObject({ code: 'ENOENT' })
    const fresh = approve()
    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(expected)
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(fresh.authorization)
  })

  it('never treats an unpublished temporary journal as authority to revoke grants', async () => {
    const original = deviceIdentityId(await loadDesktopIdentity())
    const { device, authorization } = approve()
    await writeFile(path.join(dir, 'feature.remote_access.identity_reset_file.tmp'), original)
    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(original)
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(authorization)
  })

  it.each(['database', 'replacement', 'cleanup'])('finishes the same reset after interrupted %s', async (phase) => {
    const { device, authorization } = approve()
    await writeFile(path.join(dir, 'remote-identity.enc'), 'damaged')
    await writeFile(path.join(dir, 'remote-identity.key'), Buffer.from(await createDeviceIdentity()).toString('base64'))
    const confirmed = await offer()
    if (phase === 'database') {
      dbh.sqlite.exec(
        "CREATE TRIGGER stop_reset BEFORE UPDATE ON api_gateway_paired_device BEGIN SELECT RAISE(ABORT, 'fault'); END"
      )
    } else
      fault.target = path.join(
        dir,
        phase === 'replacement' ? 'remote-identity.enc' : 'feature.remote_access.identity_reset_file.tmp'
      )
    try {
      await expect(loadDesktopIdentity({ confirmed })).rejects.toThrow()
      expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(
        phase === 'database' ? authorization : undefined
      )
    } finally {
      dbh.sqlite.exec('DROP TRIGGER IF EXISTS stop_reset')
      fault.target = ''
    }
    const expected = (await files())['feature.remote_access.identity_reset_file']
    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(expected)
    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(expected)
    expect(storage.encryptStringAsync).toHaveBeenCalledOnce()
    expect(await files()).toEqual({
      'remote-identity.enc': expect.any(String),
      'feature.remote_access.identity_backup_file': 'damaged'
    })
    expect(devices.list()).toEqual([])
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toBeUndefined()
  })

  it('keeps the journal and old file while a reader blocks revocation, even on a zero-row retry', async () => {
    const { device } = approve()
    const live = path.join(dir, 'remote-identity.enc')
    const journal = path.join(dir, 'feature.remote_access.identity_reset_file')
    await writeFile(live, 'damaged')
    const confirmed = await offer()
    const writer = dbh.sqlite
    const timeout = writer.pragma('busy_timeout', { simple: true })
    const checkpoint = vi.mocked(application.get('DbService').checkpointTruncate)
    checkpoint.mockImplementation(() => checkpointTruncateAssert(writer))
    const reader = new Database(writer.name, { readonly: true })
    try {
      writer.pragma('busy_timeout = 0')
      checkpointTruncateAssert(writer)
      reader.exec('BEGIN')
      reader.prepare('SELECT * FROM api_gateway_paired_device').all()
      await expect(loadDesktopIdentity({ confirmed })).rejects.toThrow(/busy=1/)
      const expected = await readFile(journal, 'utf8')
      expect(devices.getRemoteAuthorization(device.id, 'phone')).toBeUndefined()
      await expect(loadDesktopIdentity()).rejects.toThrow(/busy=1/)
      expect(await readFile(live, 'utf8')).toBe('damaged')

      reader.exec('COMMIT')
      expect(deviceIdentityId(await loadDesktopIdentity())).toBe(expected)
      await expect(stat(journal)).rejects.toMatchObject({ code: 'ENOENT' })

      // Inspect the main database without its WAL to detect revocations that only reached the log.
      const snapshot = path.join(dir, 'checkpoint.db')
      await copyFile(writer.name, snapshot)
      const saved = new Database(snapshot, { readonly: true })
      try {
        expect(
          saved
            .prepare('SELECT agent_grant_id, configuration_grant_id FROM api_gateway_paired_device WHERE id = ?')
            .get(device.id)
        ).toEqual({ agent_grant_id: null, configuration_grant_id: null })
      } finally {
        saved.close()
      }
    } finally {
      reader.close()
      writer.pragma(`busy_timeout = ${timeout}`)
      checkpoint.mockReset()
    }
  })

  it('blocks an inconsistent journal even if the live identity is valid', async () => {
    await loadDesktopIdentity()
    await writeFile(path.join(dir, 'feature.remote_access.identity_reset_file'), 'other')
    const before = await files()
    const onResetAvailable = vi.fn()
    await expect(loadDesktopIdentity({ onResetAvailable })).rejects.toThrow()
    expect(onResetAvailable).not.toHaveBeenCalled()
    expect(await files()).toEqual(before)
  })

  it('reuses plaintext identity on Linux when the key store fails despite async POSIX availability', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    keyStore.syncAvailable = false
    expectedSyncProbeCalls = 1

    const created = deviceIdentityId(await loadDesktopIdentity())

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(created)
    expect(await files()).toEqual({ 'remote-identity.key': expect.any(String) })
    await expect(stat(path.join(dir, 'remote-identity.enc'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(storage.encryptStringAsync).toHaveBeenCalledTimes(0)
  })

  it('keeps missing-key recovery retry-only until async Linux encryption is protected', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    expectedSyncProbeCalls = 3
    const { device, authorization } = approve()
    const onResetAvailable = vi.fn()
    storage.encryptStringAsync.mockImplementation(async (value) => Buffer.from('v10' + value))
    for (let i = 0; i < 2; i++) {
      await expect(loadDesktopIdentity({ onResetAvailable })).rejects.toThrow()
      expect(onResetAvailable).not.toHaveBeenCalled()
    }
    storage.encryptStringAsync.mockImplementation(async (value) => Buffer.from('v11' + value))
    expect((await offer()).devices).toBe(1)
    expect(await files()).toEqual({})
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(authorization)
  })

  it('refuses a round-trippable Linux fallback before staging or revoking access', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    expectedSyncProbeCalls = 3
    const { device, authorization } = approve()
    await writeFile(path.join(dir, 'remote-identity.enc'), 'damaged')
    storage.encryptStringAsync.mockImplementation(async (value) => Buffer.from('v11' + value))
    const confirmed = await offer()
    storage.decryptStringAsync.mockImplementation(async (value) => ({
      result: value.toString().replace(/^v1[01]/, ''),
      shouldReEncrypt: false
    }))
    storage.encryptStringAsync.mockImplementationOnce(async (value) => Buffer.from('v10' + value))
    await expect(loadDesktopIdentity({ confirmed })).rejects.toThrow(/protected/)
    expect(await files()).toEqual({ 'remote-identity.enc': 'damaged' })
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(authorization)
    await loadDesktopIdentity({ confirmed })
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toBeUndefined()
  })

  it('blocks replay of a Linux journal with a fallback-encrypted candidate', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    expectedSyncProbeCalls = 1
    const { device, authorization } = approve()
    const identity = await createDeviceIdentity()
    const encoded = Buffer.from(identity).toString('base64')
    await writeFile(path.join(dir, 'feature.remote_access.identity_reset_file'), deviceIdentityId(identity))
    await writeFile(path.join(dir, 'feature.remote_access.staged_identity_file'), 'v10' + encoded)
    storage.decryptStringAsync.mockResolvedValue({ result: encoded, shouldReEncrypt: false })
    const original = await files()
    await expect(loadDesktopIdentity()).rejects.toThrow(/protected/)
    expect(await files()).toEqual(original)
    expect(devices.getRemoteAuthorization(device.id, 'phone')).toEqual(authorization)
  })

  it('seals identity on Linux when the OS key store is available', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    keyStore.syncAvailable = true
    expectedSyncProbeCalls = 1

    storage.encryptStringAsync.mockImplementationOnce(async (value) => Buffer.from('v11' + value))
    await loadDesktopIdentity()

    expect((await readFile(path.join(dir, 'remote-identity.enc'), 'utf8')).startsWith('v11')).toBe(true)
    await expect(stat(path.join(dir, 'remote-identity.key'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('uses async key-store availability on darwin without a synchronous probe', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')

    await loadDesktopIdentity()

    expect(storage.isAsyncEncryptionAvailable).toHaveBeenCalledTimes(1)
    expect(storage.isEncryptionAvailable).toHaveBeenCalledTimes(0)
  })

  it('creates and reloads an identity when no OS key store exists', async () => {
    keyStore.available = false

    const created = deviceIdentityId(await loadDesktopIdentity())

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(created)
    const file = path.join(dir, 'remote-identity.key')
    if (!windows) expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('keeps the identity sealed when the OS key store is available', async () => {
    const created = deviceIdentityId(await loadDesktopIdentity())

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(created)
    expect((await readFile(path.join(dir, 'remote-identity.enc'), 'utf8')).startsWith('sealed:')).toBe(true)
    if (!windows) expect((await stat(path.join(dir, 'remote-identity.enc'))).mode & 0o777).toBe(0o600)
    await expect(stat(path.join(dir, 'remote-identity.key'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses to replace a sealed identity when the key store becomes unavailable', async () => {
    await loadDesktopIdentity()
    const before = await files()
    keyStore.available = false

    await expect(loadDesktopIdentity()).rejects.toThrow('OS-protected key storage is unavailable')
    await expect(stat(path.join(dir, 'remote-identity.key'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await files()).toEqual(before)
  })

  it('keeps using a plaintext identity after a key store appears', async () => {
    keyStore.available = false
    const created = deviceIdentityId(await loadDesktopIdentity())
    const before = await files()
    keyStore.available = true

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(created)
    expect(await files()).toEqual(before)
    expect(storage.encryptStringAsync).toHaveBeenCalledTimes(0)
  })

  it('reloads a plaintext identity without requiring an interactive key store', async () => {
    keyStore.available = false
    const created = deviceIdentityId(await loadDesktopIdentity())
    const before = await files()
    storage.isAsyncEncryptionAvailable.mockRejectedValue(new Error('Key store requires interactive login'))

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(created)
    expect(await files()).toEqual(before)
    expect(storage.encryptStringAsync).toHaveBeenCalledTimes(0)
  })

  it.each([false, true])('reuses sealed identity without rewriting when shouldReEncrypt is %s', async (value) => {
    const identity = await createDeviceIdentity()
    const sealed = `sealed:${Buffer.from(identity).toString('base64')}`
    await writeFile(path.join(dir, 'remote-identity.enc'), sealed)
    keyStore.shouldReEncrypt = value

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(deviceIdentityId(identity))
    expect(await files()).toEqual({ 'remote-identity.enc': sealed })
    expect(storage.encryptStringAsync).toHaveBeenCalledTimes(0)
  })

  it('prefers the encrypted identity when both files exist', async () => {
    const identity = await createDeviceIdentity()
    await writeFile(path.join(dir, 'remote-identity.enc'), `sealed:${Buffer.from(identity).toString('base64')}`)
    await writeFile(path.join(dir, 'remote-identity.key'), Buffer.from(await createDeviceIdentity()).toString('base64'))
    const before = await files()

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(deviceIdentityId(identity))
    expect(await files()).toEqual(before)
  })

  it('treats Linux basic_text as insecure regardless of availability', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    keyStore.syncAvailable = true
    expectedSyncProbeCalls = 1
    keyStore.backend = 'basic_text'
    const created = deviceIdentityId(await loadDesktopIdentity())

    expect(deviceIdentityId(await loadDesktopIdentity())).toBe(created)
    expect(await files()).toEqual({ 'remote-identity.key': expect.any(String) })
    if (!windows) expect((await stat(path.join(dir, 'remote-identity.key'))).mode & 0o777).toBe(0o600)
    expect(storage.encryptStringAsync).toHaveBeenCalledTimes(0)
  })

  it('preserves sealed identity on Linux basic_text', async () => {
    await loadDesktopIdentity()
    const before = await files()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    keyStore.syncAvailable = true
    expectedSyncProbeCalls = 1
    keyStore.backend = 'basic_text'

    await expect(loadDesktopIdentity()).rejects.toThrow('OS-protected key storage is unavailable')
    expect(await files()).toEqual(before)
    expect(storage.decryptStringAsync).toHaveBeenCalledTimes(0)
  })

  it.each(['absent', 'sealed'])('propagates availability rejection with %s identity untouched', async (existing) => {
    if (existing !== 'absent') {
      keyStore.available = existing === 'sealed'
      await loadDesktopIdentity()
    }
    const before = await files()
    const failure = new Error('availability denied')
    storage.isAsyncEncryptionAvailable.mockRejectedValueOnce(failure)

    await expect(loadDesktopIdentity()).rejects.toBe(failure)
    expect(await files()).toEqual(before)
  })

  it('propagates decryption rejection without falling back to plaintext or replacing files', async () => {
    await loadDesktopIdentity()
    await writeFile(path.join(dir, 'remote-identity.key'), Buffer.from(await createDeviceIdentity()).toString('base64'))
    const before = await files()
    const failure = new Error('decryption denied')
    storage.decryptStringAsync.mockRejectedValueOnce(failure)

    await expect(loadDesktopIdentity()).rejects.toBe(failure)
    expect(await files()).toEqual(before)
  })

  it('propagates encryption rejection without writing either identity file', async () => {
    const failure = new Error('encryption denied')
    storage.encryptStringAsync.mockRejectedValueOnce(failure)

    await expect(loadDesktopIdentity()).rejects.toBe(failure)
    expect(await files()).toEqual({})
  })

  it('waits for async encryption before exclusively creating the sealed file', async () => {
    let encrypted!: (value: Buffer) => void
    let entered!: () => void
    const entry = new Promise<void>((resolve) => {
      entered = resolve
    })
    let base64 = ''
    storage.encryptStringAsync.mockImplementationOnce((value) => {
      base64 = value
      entered()
      return new Promise((resolve) => {
        encrypted = resolve
      })
    })
    let settled = false
    const pending = loadDesktopIdentity().finally(() => {
      settled = true
    })
    await entry
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    expect(await files()).toEqual({})
    encrypted(Buffer.from(`sealed:${base64}`))

    expect(deviceIdentityId(await pending)).toBe(deviceIdentityId(Buffer.from(base64, 'base64')))
    expect(await files()).toEqual({ 'remote-identity.enc': `sealed:${base64}` })
    if (!windows) expect((await stat(path.join(dir, 'remote-identity.enc'))).mode & 0o777).toBe(0o600)
  })

  it('waits for async decryption and returns the existing identity unchanged', async () => {
    const identity = await createDeviceIdentity()
    const sealed = `sealed:${Buffer.from(identity).toString('base64')}`
    await writeFile(path.join(dir, 'remote-identity.enc'), sealed)
    let decrypted!: (value: { result: string; shouldReEncrypt: boolean }) => void
    let entered!: () => void
    const entry = new Promise<void>((resolve) => {
      entered = resolve
    })
    storage.decryptStringAsync.mockImplementationOnce(() => {
      entered()
      return new Promise((resolve) => {
        decrypted = resolve
      })
    })
    let settled = false
    const pending = loadDesktopIdentity().finally(() => {
      settled = true
    })
    await entry
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    decrypted({ result: Buffer.from(identity).toString('base64'), shouldReEncrypt: true })

    expect(deviceIdentityId(await pending)).toBe(deviceIdentityId(identity))
    expect(await files()).toEqual({ 'remote-identity.enc': sealed })
  })

  it('rejects an exclusive-create collision without overwriting the winning file', async () => {
    storage.encryptStringAsync.mockImplementationOnce(async (value) => {
      await writeFile(path.join(dir, 'remote-identity.enc'), 'other writer')
      return Buffer.from(`sealed:${value}`)
    })

    await expect(loadDesktopIdentity()).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await files()).toEqual({ 'remote-identity.enc': 'other writer' })
  })

  it.each(['remote-identity.enc', 'remote-identity.key'])(
    'rejects corrupt identity in %s without replacement',
    async (file) => {
      await writeFile(path.join(dir, file), 'corrupt')
      const before = await files()

      await expect(loadDesktopIdentity()).rejects.toThrow()
      expect(await files()).toEqual(before)
    }
  )

  it('propagates read errors other than ENOENT without generating a replacement', async () => {
    await mkdir(path.join(dir, 'remote-identity.enc'))

    await expect(loadDesktopIdentity()).rejects.toMatchObject({ code: 'EISDIR' })
    expect((await stat(path.join(dir, 'remote-identity.enc'))).isDirectory()).toBe(true)
    await expect(stat(path.join(dir, 'remote-identity.key'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
