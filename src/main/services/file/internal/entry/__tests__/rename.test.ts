import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AbsoluteFilePath } from '@shared/types/file'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { application } = await import('@application')
const { fileEntryService } = await import('@data/services/FileEntryService')
const { fileRefService } = await import('@data/services/FileRefService')
const { rename } = await import('../rename')
const { read } = await import('../../content/read')
const { writeIfUnchanged } = await import('../../content/write')
const { createInternal, ensureExternal } = await import('../create')

import { KeyedMutex } from '@shared/utils/async'

import type { FileManagerDeps } from '../../deps'

describe('internal/entry/rename', () => {
  const dbh = setupTestDatabase()
  let tmp: string
  let filesDir: string
  let deps: FileManagerDeps

  beforeEach(async () => {
    MockMainDbServiceUtils.setDb(dbh.db)
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-fm-renametest-'))
    filesDir = path.join(tmp, 'Files')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(filesDir, { recursive: true })
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.files.data') {
        return filename ? path.join(filesDir, filename) : filesDir
      }
      return path.join(tmp, key, filename ?? '')
    })
    deps = {
      fileEntryService,
      fileRefService,
      danglingCache: {
        check: vi.fn(),
        onFsEvent: vi.fn(),
        addEntry: vi.fn(),
        removeEntry: vi.fn(),
        initFromDb: vi.fn(),
        subscribe: vi.fn(() => () => {}),
        onDanglingStateChanged: vi.fn(() => ({ dispose: () => {} })),
        clear: vi.fn()
      },
      versionCache: { get: vi.fn(), set: vi.fn(), invalidate: vi.fn(), clear: vi.fn() },
      contentWriteLock: new KeyedMutex()
    }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(tmp, { recursive: true, force: true })
  })

  it('updates DB name only for internal entries (physical UUID path unchanged)', async () => {
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new Uint8Array([0x01]),
      name: 'old',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })
    const renamed = await rename(deps, created.id, 'new')
    expect(renamed.name).toBe('new')
    expect(renamed.ext).toBe('txt')
    // physical path is still UUID-based; the file exists at the same place
    const physical = path.join(filesDir, `${created.id}.txt`)
    const buf = await readFile(physical)
    expect(buf.length).toBe(1)
  })

  it('keeps content readable while changing an internal extension and changing it back', async () => {
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new TextEncoder().encode('payload'),
      name: 'blob',
      ext: 'bin',
      cleanupPolicy: 'manual'
    })

    const snapshot = await read(deps, created.id)
    const renamed = await rename(deps, created.id, 'blob.txt', true)
    expect(renamed).toMatchObject({ name: 'blob', ext: 'txt', size: 7 })
    expect(fileEntryService.getById(created.id)).toMatchObject({ name: 'blob', ext: 'txt' })
    await expect(
      writeIfUnchanged(
        deps,
        created.id,
        'stale edit',
        snapshot.version,
        undefined,
        path.join(filesDir, `${created.id}.bin`) as AbsoluteFilePath
      )
    ).rejects.toMatchObject({ code: 'FILE_EDIT_TARGET_CHANGED' })
    await expect(read(deps, created.id)).resolves.toMatchObject({ content: 'payload', mime: 'text/plain' })
    expect(await readFile(path.join(filesDir, `${created.id}.txt`), 'utf8')).toBe('payload')
    await expect(readFile(path.join(filesDir, `${created.id}.bin`))).rejects.toMatchObject({ code: 'ENOENT' })

    const restored = await rename(deps, created.id, 'blob.bin', true)
    expect(restored).toMatchObject({ name: 'blob', ext: 'bin', size: 7 })
    expect(await readFile(path.join(filesDir, `${created.id}.bin`), 'utf8')).toBe('payload')
    await expect(readFile(path.join(filesDir, `${created.id}.txt`))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('repairs an extension-bearing stored name even when the input matches that name', async () => {
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new Uint8Array([0x01]),
      name: 'blob.txt',
      ext: 'bin',
      cleanupPolicy: 'manual'
    })

    const renamed = await rename(deps, created.id, 'blob.txt', true)
    expect(renamed).toMatchObject({ name: 'blob', ext: 'txt' })
    expect(await readFile(path.join(filesDir, `${created.id}.txt`))).toEqual(Buffer.from([0x01]))
  })

  it('preserves dotted display stems for existing main-process callers', async () => {
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new Uint8Array([0x01]),
      name: 'translated',
      ext: 'pdf',
      cleanupPolicy: 'manual'
    })

    const renamed = await rename(deps, created.id, 'research paper.zh-CN')
    expect(renamed).toMatchObject({ name: 'research paper.zh-CN', ext: 'pdf' })
    expect(await readFile(path.join(filesDir, `${created.id}.pdf`))).toEqual(Buffer.from([0x01]))
  })

  it('rejects an occupied internal extension target without changing either file or the row', async () => {
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new TextEncoder().encode('source'),
      name: 'blob',
      ext: 'bin',
      cleanupPolicy: 'manual'
    })
    const target = path.join(filesDir, `${created.id}.txt`)
    await writeFile(target, 'occupied')

    await expect(rename(deps, created.id, 'blob.txt', true)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(fileEntryService.getById(created.id)).toMatchObject({ name: 'blob', ext: 'bin' })
    expect(await readFile(path.join(filesDir, `${created.id}.bin`), 'utf8')).toBe('source')
    expect(await readFile(target, 'utf8')).toBe('occupied')
  })

  it('restores the original internal path when the metadata update fails', async () => {
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new TextEncoder().encode('source'),
      name: 'blob',
      ext: 'bin',
      cleanupPolicy: 'manual'
    })
    const error = new Error('DB write failed')
    vi.spyOn(deps.fileEntryService, 'update').mockImplementationOnce(() => {
      throw error
    })

    await expect(rename(deps, created.id, 'blob.txt', true)).rejects.toBe(error)
    expect(fileEntryService.getById(created.id)).toMatchObject({ name: 'blob', ext: 'bin' })
    expect(await readFile(path.join(filesDir, `${created.id}.bin`), 'utf8')).toBe('source')
    await expect(readFile(path.join(filesDir, `${created.id}.txt`))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects an invalid extension before changing the internal file or row', async () => {
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new Uint8Array([0x01]),
      name: 'blob',
      ext: 'bin',
      cleanupPolicy: 'manual'
    })

    await expect(rename(deps, created.id, 'blob.bad ext', true)).rejects.toThrow()
    expect(fileEntryService.getById(created.id)).toMatchObject({ name: 'blob', ext: 'bin' })
    expect(await readFile(path.join(filesDir, `${created.id}.bin`))).toEqual(Buffer.from([0x01]))
  })

  it('treats unchanged internal names as a no-op (no DB write)', async () => {
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new Uint8Array([0x01]),
      name: 'same',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })

    const renamed = await rename(deps, created.id, 'same')

    expect(renamed.updatedAt).toBe(created.updatedAt)
  })

  it('renames external file on disk and updates DB externalPath + name', async () => {
    const original = path.join(tmp, 'before.txt')
    await writeFile(original, 'hello')
    const entry = await ensureExternal(deps, { externalPath: original as AbsoluteFilePath, cleanupPolicy: 'manual' })
    const renamed = await rename(deps, entry.id, 'after')
    expect(renamed.name).toBe('after')
    const expectedPath = path.join(tmp, 'after.txt')
    if (renamed.origin !== 'external') throw new Error('expected external entry')
    expect(renamed.externalPath).toBe(expectedPath)
    expect(await readFile(expectedPath, 'utf-8')).toBe('hello')
  })

  it('throws and leaves DB unchanged when external rename target already exists', async () => {
    const original = path.join(tmp, 'a.txt')
    const collision = path.join(tmp, 'b.txt')
    await writeFile(original, 'A')
    await writeFile(collision, 'B')
    const entry = await ensureExternal(deps, { externalPath: original as AbsoluteFilePath, cleanupPolicy: 'manual' })
    await expect(rename(deps, entry.id, 'b')).rejects.toThrow()
    const stored = fileEntryService.getById(entry.id)
    expect(stored.name).toBe('a')
    if (stored.origin !== 'external') throw new Error('expected external entry')
    expect(stored.externalPath).toBe(original)
    // Both files still exist with their original content
    expect(await readFile(original, 'utf-8')).toBe('A')
    expect(await readFile(collision, 'utf-8')).toBe('B')
  })

  it('treats NFC and NFD spellings as distinct byte-faithful targets (renames, not a no-op)', async () => {
    // externalPath is stored byte-faithful (no NFC), so an NFC-stored entry
    // renamed to the NFD spelling of the same display name is a REAL rename to
    // a byte-distinct target, not a short-circuited no-op. Explicit escape
    // construction — relying on source-literal `é` is unreliable because
    // editors/formatters may NFC-normalize on save.
    const nfcName = 'qu\u00e9' // 'qué' — single codepoint U+00E9 (NFC)
    const nfdName = 'qu\u0065\u0301' // 'qué' — e + combining acute (NFD)
    expect(nfcName).not.toBe(nfdName) // byte-distinct strings
    expect(nfcName.normalize('NFC')).toBe(nfdName.normalize('NFC'))

    const filePath = path.join(tmp, `${nfcName}.txt`)
    await writeFile(filePath, 'x')
    const entry = await ensureExternal(deps, { externalPath: filePath as AbsoluteFilePath, cleanupPolicy: 'manual' })
    if (entry.origin !== 'external') throw new Error('expected external entry')
    expect(entry.externalPath).toBe(filePath) // byte-faithful NFC, no fold

    // Rename to the NFD spelling — same logical name, byte-distinct target.
    const result = await rename(deps, entry.id, nfdName)

    expect(result.id).toBe(entry.id)
    if (result.origin !== 'external' || entry.origin !== 'external') {
      throw new Error('expected external entries')
    }
    expect(result.name).toBe(nfdName)
    expect(result.externalPath).toBe(path.join(tmp, `${nfdName}.txt`)) // byte-faithful NFD
  })

  it('allows a case-only rename when the existing file at target is the same inode', async () => {
    // On case-insensitive filesystems (macOS APFS / Windows NTFS), `exists`
    // reports the file under its on-disk case, so `Foo.pdf → foo.pdf`
    // previously misfired as "target already exists". Verified via mock so
    // the test works on case-sensitive CI filesystems too.
    const original = path.join(tmp, 'CaseOnly.txt')
    await writeFile(original, 'C')
    const entry = await ensureExternal(deps, { externalPath: original as AbsoluteFilePath, cleanupPolicy: 'manual' })

    // Force the "target exists" path: pretend the lowercased path exists,
    // and resolves to the same inode as the original.
    const fsModule = await import('@main/utils/file')
    vi.spyOn(fsModule, 'exists').mockResolvedValue(true)
    vi.spyOn(fsModule, 'isSameFile').mockResolvedValue(true)

    const result = await rename(deps, entry.id, 'caseonly')
    expect(result.name).toBe('caseonly')
    // Physical file moved to the new case
    expect(await readFile(path.join(tmp, 'caseonly.txt'), 'utf-8')).toBe('C')
  })

  it('still throws when target exists and is a different physical file', async () => {
    // Regression guard: the case-only rename branch must NOT swallow real collisions.
    const original = path.join(tmp, 'src-collide.txt')
    const collision = path.join(tmp, 'dst-collide.txt')
    await writeFile(original, 'S')
    await writeFile(collision, 'D')
    const entry = await ensureExternal(deps, { externalPath: original as AbsoluteFilePath, cleanupPolicy: 'manual' })

    await expect(rename(deps, entry.id, 'dst-collide')).rejects.toThrow(/already exists/)
    // No DB or FS state change
    const stored = fileEntryService.getById(entry.id)
    if (stored.origin !== 'external') throw new Error('expected external entry')
    expect(stored.externalPath).toBe(original)
    expect(await readFile(original, 'utf-8')).toBe('S')
    expect(await readFile(collision, 'utf-8')).toBe('D')
  })

  it('rolls FS back when the DB update fails after fsMove (best-effort skew repair)', async () => {
    // Simulate a DB-update failure between fsMove and setExternalPathAndName.
    // The rollback contract says: move the file back to its original path so
    // the on-disk state stays consistent with the DB row that did NOT update.
    // The original error from the DB is what callers see; the rollback is
    // silent on success.
    const original = path.join(tmp, 'rollback-old.txt')
    await writeFile(original, 'payload')
    const entry = await ensureExternal(deps, { externalPath: original as AbsoluteFilePath, cleanupPolicy: 'manual' })

    const dbErr = new Error('UNIQUE constraint failed: file_entry.externalPath')
    const spy = vi.spyOn(deps.fileEntryService, 'setExternalPathAndName').mockImplementationOnce(() => {
      throw dbErr
    })

    await expect(rename(deps, entry.id, 'rollback-new')).rejects.toBe(dbErr)
    spy.mockRestore()

    // FS rollback succeeded: file is back at the original path; nothing left
    // at the target.
    const targetPath = path.join(tmp, 'rollback-new.txt')
    const { existsSync } = await import('node:fs')
    expect(existsSync(original)).toBe(true)
    expect(existsSync(targetPath)).toBe(false)
    expect(await readFile(original, 'utf-8')).toBe('payload')

    // DB row was not mutated — externalPath still points at the original.
    const dbRow = fileEntryService.findById(entry.id)
    if (dbRow?.origin !== 'external') throw new Error('expected external entry')
    expect(dbRow.externalPath).toBe(original)
    expect(dbRow.name).toBe(entry.name)
  })

  it('rejects newName with `..` path segment before any FS or DB side effect (external)', async () => {
    // Path-traversal guard: `path.join(dir, '../evil.txt')` resolves outside
    // `dir`. SafeNameSchema's path-separator refine catches `/` and `\`, but
    // a name like `..` alone also produces a traversal — both must be
    // rejected before `fsMove` or the SQL UPDATE runs.
    const original = path.join(tmp, 'safe.txt')
    await writeFile(original, 'payload')
    const entry = await ensureExternal(deps, { externalPath: original as AbsoluteFilePath, cleanupPolicy: 'manual' })

    await expect(rename(deps, entry.id, '../evil')).rejects.toThrow()

    // FS untouched: file still at original, no leak outside `tmp`.
    const { existsSync } = await import('node:fs')
    expect(existsSync(original)).toBe(true)
    expect(existsSync(path.join(path.dirname(tmp), 'evil.txt'))).toBe(false)
    // DB row untouched.
    const dbRow = fileEntryService.findById(entry.id)
    if (dbRow?.origin !== 'external') throw new Error('expected external entry')
    expect(dbRow.externalPath).toBe(original)
    expect(dbRow.name).toBe(entry.name)
  })

  it('rejects newName with a path separator before any FS or DB side effect (external)', async () => {
    const original = path.join(tmp, 'safe2.txt')
    await writeFile(original, 'payload')
    const entry = await ensureExternal(deps, { externalPath: original as AbsoluteFilePath, cleanupPolicy: 'manual' })

    await expect(rename(deps, entry.id, 'sub/path')).rejects.toThrow()

    const { existsSync } = await import('node:fs')
    expect(existsSync(original)).toBe(true)
    expect(existsSync(path.join(tmp, 'sub/path.txt'))).toBe(false)
    const dbRow = fileEntryService.findById(entry.id)
    if (dbRow?.origin !== 'external') throw new Error('expected external entry')
    expect(dbRow.externalPath).toBe(original)
    expect(dbRow.name).toBe(entry.name)
  })

  it('rejects newName with null byte before delegating to FileEntryService.update (internal)', async () => {
    // Internal rename short-circuits to `fileEntryService.update({ name })`.
    // The `SafeNameSchema.parse(newName)` guard at the top of `rename()`
    // catches the bad name before the SQL UPDATE; otherwise the row would
    // commit and only fail at the `rowToFileEntry` parse on re-read.
    const created = await createInternal(deps, {
      source: 'bytes',
      data: new Uint8Array([0x01]),
      name: 'safe',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })

    await expect(rename(deps, created.id, 'has\0null')).rejects.toThrow()

    // DB row name unchanged — proves the early-bail short-circuited the
    // service update before the SQL commit.
    const refetched = fileEntryService.findById(created.id)
    expect(refetched?.name).toBe('safe')
  })
})
