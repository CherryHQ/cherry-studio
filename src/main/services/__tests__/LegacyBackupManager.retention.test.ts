import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Readable } from 'node:stream'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BackupManager } from '../LegacyBackupManager'

vi.mock('@main/utils/system', () => ({
  getDeviceType: () => 'mac',
  getHostname: () => 'test-host'
}))

vi.mock('better-sqlite3', () => ({
  default: vi.fn(() => ({
    pragma: vi.fn(() => 'ok'),
    close: vi.fn()
  }))
}))

// Real fs-extra throughout. The hook rewrites a directory listing so a test can pin the enumeration
// order or append a name that vanishes between readdir and lstat.
let { shapeListing } = vi.hoisted(() => ({ shapeListing: (names: string[]) => names }))

vi.mock('fs-extra', async (importOriginal) => {
  // The CommonJS exports object carries every function; the ESM namespace lists only some names.
  const actual = (await importOriginal<{ default: Record<string, unknown> }>()).default
  const readdir = actual.readdir as (dir: string) => Promise<string[]>
  return {
    ...actual,
    default: actual,
    readdir: async (dir: string) => shapeListing(await readdir(dir))
  }
})

const backupFileName = (timestamp: string) => `cherry-studio.${timestamp}.test-host.mac.zip`

// A manual backup carries a 14-digit seconds timestamp and an automatic one a 17-digit milliseconds
// timestamp; both forms share one directory.
const OLDEST = backupFileName('20250101000000000')
const MIDDLE = backupFileName('20250102000000000')
const NEWEST = backupFileName('20250103000000000')
const SECONDS = backupFileName('20250102000000')
const MILLIS_500 = backupFileName('20250102000000500')

describe('BackupManager retention order', () => {
  let backupManager: BackupManager
  const tempDirs: string[] = []

  const createTempDir = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'backup-retention-'))
    tempDirs.push(dir)
    return dir
  }

  const writeFileAt = (dir: string, fileName: string, modifiedAt: Date) => {
    const filePath = path.join(dir, fileName)
    writeFileSync(filePath, fileName)
    utimesSync(filePath, modifiedAt, modifiedAt)
    return filePath
  }

  const remainingEntries = (dir: string) => readdirSync(dir).sort()

  // Retention runs right after a backup has been written, so the write itself is stubbed out and
  // only the files already in the directory matter.
  const runLocalRetention = (backupDir: string, maxBackups: number) => {
    vi.spyOn(backupManager as any, 'backupDirect').mockResolvedValue(path.join(backupDir, 'fresh.zip'))
    return backupManager.backupToLocalDir(null, undefined, { localBackupDir: backupDir, maxBackups })
  }

  const createRemoteBackups = (entries: Array<[fileName: string, modifiedTime: string]>) => {
    const stored = new Map(entries)
    return {
      stored,
      deleteFile: vi.fn(async (fileName: string) => {
        stored.delete(fileName)
      })
    }
  }

  beforeEach(() => {
    MockApplicationUtils.setService('VaultService', { assertWritable: vi.fn() })
    backupManager = new BackupManager()
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    shapeListing = (names) => names
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the newest backup by file-name timestamp even when its mtime is the oldest', async () => {
    const backupDir = createTempDir()
    writeFileAt(backupDir, OLDEST, new Date('2026-01-01T00:00:00Z'))
    writeFileAt(backupDir, MIDDLE, new Date('2026-01-02T00:00:00Z'))
    writeFileAt(backupDir, NEWEST, new Date('2024-01-01T00:00:00Z'))

    const { cleanupError } = await runLocalRetention(backupDir, 1)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([NEWEST])
  })

  it('breaks an mtime tie deterministically by the file-name timestamp', async () => {
    const tied = new Date('2025-06-01T00:00:00Z')

    // Both enumeration orders are pinned: the directory order is not a retention policy.
    for (const reversed of [false, true]) {
      const backupDir = createTempDir()
      for (const fileName of [OLDEST, MIDDLE, NEWEST]) writeFileAt(backupDir, fileName, tied)
      shapeListing = (names) => (reversed ? names.sort().reverse() : names.sort())

      const { cleanupError } = await runLocalRetention(backupDir, 2)

      expect(cleanupError).toBeNull()
      expect(remainingEntries(backupDir)).toEqual([MIDDLE, NEWEST])
    }
  })

  it('does not let a future mtime keep an outdated backup forever', async () => {
    const backupDir = createTempDir()
    writeFileAt(backupDir, OLDEST, new Date('2099-01-01T00:00:00Z'))
    writeFileAt(backupDir, MIDDLE, new Date('2025-01-02T00:00:00Z'))
    writeFileAt(backupDir, NEWEST, new Date('2025-01-03T00:00:00Z'))

    const { cleanupError } = await runLocalRetention(backupDir, 2)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([MIDDLE, NEWEST])
  })

  it('leaves a symlink entry out of retention and never deletes it', async () => {
    const backupDir = createTempDir()
    const targetPath = writeFileAt(createTempDir(), 'elsewhere.zip', new Date('2099-01-01T00:00:00Z'))
    const linkName = backupFileName('20260101000000000')
    symlinkSync(targetPath, path.join(backupDir, linkName))
    writeFileAt(backupDir, OLDEST, new Date('2025-01-01T00:00:00Z'))
    writeFileAt(backupDir, MIDDLE, new Date('2025-01-02T00:00:00Z'))
    writeFileAt(backupDir, NEWEST, new Date('2025-01-03T00:00:00Z'))

    const { cleanupError } = await runLocalRetention(backupDir, 2)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([MIDDLE, NEWEST, linkName])
    expect(lstatSync(path.join(backupDir, linkName)).isSymbolicLink()).toBe(true)
    expect(readFileSync(targetPath, 'utf8')).toBe('elsewhere.zip')
    await expect(backupManager.listLocalBackupFiles(null, backupDir)).resolves.toMatchObject([
      { fileName: NEWEST },
      { fileName: MIDDLE }
    ])
  })

  it('cleans up normally when the backup directory holds a dangling symlink', async () => {
    const backupDir = createTempDir()
    const danglingName = backupFileName('20200101000000000')
    symlinkSync(path.join(backupDir, 'missing.zip'), path.join(backupDir, danglingName))
    writeFileAt(backupDir, OLDEST, new Date('2025-01-01T00:00:00Z'))
    writeFileAt(backupDir, MIDDLE, new Date('2025-01-02T00:00:00Z'))
    writeFileAt(backupDir, NEWEST, new Date('2025-01-03T00:00:00Z'))

    const { cleanupError } = await runLocalRetention(backupDir, 2)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([danglingName, MIDDLE, NEWEST])
  })

  it('skips an entry that disappears between listing and stat instead of failing the whole listing', async () => {
    const backupDir = createTempDir()
    writeFileAt(backupDir, OLDEST, new Date('2025-01-01T00:00:00Z'))
    writeFileAt(backupDir, MIDDLE, new Date('2025-01-02T00:00:00Z'))
    writeFileAt(backupDir, NEWEST, new Date('2025-01-03T00:00:00Z'))
    const vanished = backupFileName('20240101000000000')
    shapeListing = (names) => [...names, vanished]

    const { cleanupError } = await runLocalRetention(backupDir, 2)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([MIDDLE, NEWEST])
  })

  it('orders mixed 14-digit and 17-digit names by the padded file-name timestamp', async () => {
    const backupDir = createTempDir()
    writeFileAt(backupDir, OLDEST, new Date('2025-06-01T00:00:00Z'))
    writeFileAt(backupDir, SECONDS, new Date('2026-01-01T00:00:00Z'))
    writeFileAt(backupDir, MILLIS_500, new Date('2024-01-01T00:00:00Z'))

    const { cleanupError } = await runLocalRetention(backupDir, 2)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([SECONDS, MILLIS_500])
  })

  it('settles a 14-digit name against the same-second 17-digit name by mtime', async () => {
    const backupDir = createTempDir()
    writeFileAt(backupDir, SECONDS, new Date('2025-06-02T00:00:00Z'))
    writeFileAt(backupDir, MIDDLE, new Date('2025-06-01T00:00:00Z'))

    const { cleanupError } = await runLocalRetention(backupDir, 1)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([SECONDS])
  })

  it('settles a 14-digit name against the same-second 17-digit name by name when mtimes tie', async () => {
    const backupDir = createTempDir()
    const tied = new Date('2025-06-01T00:00:00Z')
    writeFileAt(backupDir, SECONDS, tied)
    writeFileAt(backupDir, MIDDLE, tied)
    // Enumerated 14-digit first, so only the name tie-breaker keeps the 17-digit name.
    shapeListing = (names) => names.sort()

    const { cleanupError } = await runLocalRetention(backupDir, 1)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([MIDDLE])
  })

  it('deletes the oldest backup first when file-name timestamps and mtimes agree', async () => {
    const backupDir = createTempDir()
    writeFileAt(backupDir, OLDEST, new Date('2025-01-01T00:00:00Z'))
    writeFileAt(backupDir, MIDDLE, new Date('2025-01-02T00:00:00Z'))
    writeFileAt(backupDir, NEWEST, new Date('2025-01-03T00:00:00Z'))

    const { cleanupError } = await runLocalRetention(backupDir, 2)

    expect(cleanupError).toBeNull()
    expect(remainingEntries(backupDir)).toEqual([MIDDLE, NEWEST])
  })

  it('orders WebDAV retention by file-name timestamp when the server mtimes disagree', async () => {
    const uploadedPath = writeFileAt(createTempDir(), 'fresh.zip', new Date('2025-06-01T00:00:00Z'))
    const remote = createRemoteBackups([
      [OLDEST, '2026-01-01T00:00:00Z'],
      [MIDDLE, '2026-01-02T00:00:00Z'],
      [NEWEST, '2024-01-01T00:00:00Z']
    ])
    vi.spyOn(backupManager as any, 'backupDirect').mockResolvedValue(uploadedPath)
    vi.spyOn(backupManager as any, 'getWebDavInstance').mockReturnValue({
      putFileContents: vi.fn().mockResolvedValue(true),
      getDirectoryContents: vi.fn(async () =>
        [...remote.stored].map(([basename, lastmod]) => ({ type: 'file', basename, lastmod, size: 1 }))
      ),
      deleteFile: remote.deleteFile
    })

    const { cleanupError } = await backupManager.backupToWebdav(null, {
      webdavHost: 'https://example.com',
      disableStream: true,
      maxBackups: 1
    })

    expect(cleanupError).toBeNull()
    expect([...remote.stored.keys()]).toEqual([NEWEST])
  })

  it('orders S3 retention by file-name timestamp when the object mtimes disagree', async () => {
    const uploadedPath = writeFileAt(createTempDir(), 'fresh.zip', new Date('2025-06-01T00:00:00Z'))
    const remote = createRemoteBackups([
      [OLDEST, '2026-01-01T00:00:00Z'],
      [MIDDLE, '2026-01-02T00:00:00Z'],
      [NEWEST, '2024-01-01T00:00:00Z']
    ])
    vi.spyOn(backupManager as any, 'backupDirect').mockResolvedValue(uploadedPath)
    vi.spyOn(backupManager as any, 'getS3Storage').mockReturnValue({
      putFileContents: vi.fn((_key: string, stream: Readable) => {
        stream.destroy()
        return {}
      }),
      listFiles: vi.fn(async () => [...remote.stored].map(([key, lastModified]) => ({ key, lastModified, size: 1 }))),
      deleteFile: remote.deleteFile
    })

    const { cleanupError } = await backupManager.backupToS3(null, {
      endpoint: 'https://s3.example.com',
      region: 'test',
      bucket: 'backups',
      accessKeyId: 'access-key',
      secretAccessKey: 'secret-key',
      autoSync: false,
      syncInterval: 0,
      maxBackups: 1
    })

    expect(cleanupError).toBeNull()
    expect([...remote.stored.keys()]).toEqual([NEWEST])
  })
})
