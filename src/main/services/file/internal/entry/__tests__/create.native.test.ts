import { mkdirSync, unlinkSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { hashContent } from '@main/utils/file/contentHash'
import { type AbsoluteFilePath, AbsoluteFilePathSchema, UrlStringSchema } from '@shared/types/file'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { application } = await import('@application')
const { fileEntryService } = await import('@data/services/FileEntryService')
const { fileRefService } = await import('@data/services/FileRefService')
const { createInternal, ensureExternal } = await import('../create')

import type { FileManagerDeps } from '../../deps'

describe('internal/entry/create.createInternal', () => {
  const dbh = setupTestDatabase()
  let tmp: string
  let filesDir: string
  let deps: FileManagerDeps

  beforeEach(async () => {
    MockMainDbServiceUtils.setDb(dbh.db)
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-fm-createtest-'))
    filesDir = path.join(tmp, 'Files')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(filesDir, { recursive: true })
    // Override application.getPath so internal entries land in the test tmpdir.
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
      versionCache: {
        get: vi.fn(),
        set: vi.fn(),
        invalidate: vi.fn(),
        clear: vi.fn()
      },
      contentWriteLock: {} as FileManagerDeps['contentWriteLock']
    }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(tmp, { recursive: true, force: true })
  })

  describe('source: bytes', () => {
    it('writes content to {filesDir}/{id}.{ext} and inserts a parsed FileEntry', async () => {
      const data = new Uint8Array([0x01, 0x02, 0x03, 0x04])
      const entry = await createInternal(deps, {
        source: 'bytes',
        data,
        name: 'doc',
        ext: 'bin',
        cleanupPolicy: 'manual'
      })
      expect(entry.origin).toBe('internal')
      expect(entry.name).toBe('doc')
      expect(entry.ext).toBe('bin')
      if (entry.origin !== 'internal') throw new Error('expected internal entry')
      expect(entry.size).toBe(4)
      expect(entry.contentHash).toBe(hashContent(data))
      const physical = path.join(filesDir, `${entry.id}.bin`)
      const onDisk = await readFile(physical)
      expect(Buffer.from(onDisk).equals(Buffer.from(data))).toBe(true)
    })

    it('always inserts a fresh entry for identical content without querying candidates', async () => {
      const data = new Uint8Array([0x01, 0x02, 0x03])
      const first = await createInternal(deps, {
        source: 'bytes',
        data,
        name: 'first',
        ext: 'bin',
        cleanupPolicy: 'manual'
      })
      const second = await createInternal(deps, {
        source: 'bytes',
        data,
        name: 'second',
        ext: 'bin',
        cleanupPolicy: 'manual'
      })
      expect(first.id).not.toBe(second.id)
    })

    it('derives the hash from actual bytes even if an untyped caller injects contentHash', async () => {
      const suppliedHash = 'xxh3-64:deadbeefdeadbeef'
      const data = new Uint8Array([0x01])
      const entry = await createInternal(deps, {
        source: 'bytes',
        data,
        name: 'provided',
        ext: 'bin',
        cleanupPolicy: 'manual',
        contentHash: suppliedHash
      } as never)
      if (entry.origin !== 'internal') throw new Error('expected internal entry')
      expect(entry.contentHash).toBe(hashContent(data))
      expect(entry.contentHash).not.toBe(suppliedHash)
    })

    it('writes a row that survives schema parse (brand contract)', async () => {
      const entry = await createInternal(deps, {
        source: 'bytes',
        data: new Uint8Array([0]),
        name: 'x',
        ext: null,
        cleanupPolicy: 'manual'
      })
      const found = fileEntryService.getById(entry.id)
      expect(found.id).toBe(entry.id)
      if (found.origin !== 'internal') throw new Error('expected internal entry')
      expect(found.size).toBe(1)
    })

    it('unlinks the physical blob when the DB insert throws (DB-FS convergence guard)', async () => {
      // Drive fileEntryService.create to fail AFTER the physical file is
      // written but BEFORE the DB row commits. Without the bestEffortCleanup
      // call in createInternal, the orphan blob would persist until the next
      // startup file sweep — the regression this test pins.
      const insertErr = Object.assign(new Error(`private input at ${filesDir}`), { code: 'SQLITE_CONSTRAINT' })
      mockMainLoggerService.warn.mockClear()
      const spy = vi.spyOn(fileEntryService, 'create').mockImplementationOnce(() => {
        throw insertErr
      })
      await expect(
        createInternal(deps, {
          source: 'bytes',
          data: new Uint8Array([1, 2, 3]),
          name: 'rollback-doc',
          ext: 'bin',
          cleanupPolicy: 'manual'
        })
      ).rejects.toBe(insertErr)
      spy.mockRestore()

      // No file should remain in filesDir — the cleanup unlinked it.
      const { readdir } = await import('node:fs/promises')
      const remaining = await readdir(filesDir)
      expect(remaining).toEqual([])
      expect(mockMainLoggerService.warn.mock.calls).toEqual([
        [expect.stringContaining('DB insert failed'), { id: expect.any(String), code: 'SQLITE_CONSTRAINT' }]
      ])
      expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toContain(filesDir)
    })

    it('reports failed rollback without logging physical paths or the private insert error', async () => {
      const insertErr = new Error(`private input at ${filesDir}`)
      mockMainLoggerService.warn.mockClear()
      vi.spyOn(fileEntryService, 'create').mockImplementationOnce((row) => {
        if (row.origin !== 'internal') throw new Error('expected internal entry')
        const physical = path.join(filesDir, `${row.id}.bin`)
        unlinkSync(physical)
        mkdirSync(physical)
        throw insertErr
      })
      await expect(
        createInternal(deps, {
          source: 'bytes',
          data: new Uint8Array([1]),
          name: 'private',
          ext: 'bin',
          cleanupPolicy: 'delete_when_unreferenced'
        })
      ).rejects.toBe(insertErr)
      expect(mockMainLoggerService.warn.mock.calls).toEqual([
        [expect.stringContaining('DB insert failed'), { id: expect.any(String), code: 'UNKNOWN' }],
        [
          expect.stringContaining('cleanup unlink failed'),
          { id: expect.any(String), code: expect.stringMatching(/^(EPERM|EISDIR)$/) }
        ]
      ])
      expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toContain(filesDir)
    })
  })

  describe('source: stream', () => {
    it('streams chunks atomically to storage and records exact size and contentHash', async () => {
      const chunks = [Buffer.from('hello '), Buffer.from('streamed '), Buffer.from('world')]
      const full = Buffer.concat(chunks)
      const entry = await createInternal(deps, {
        source: 'stream',
        stream: Readable.from(chunks),
        name: 'chunked',
        ext: 'txt',
        cleanupPolicy: 'manual'
      })
      expect(entry.origin).toBe('internal')
      if (entry.origin !== 'internal') throw new Error('expected internal entry')
      expect(entry.size).toBe(full.byteLength)
      expect(entry.contentHash).toBe(hashContent(full))
      const onDisk = await readFile(path.join(filesDir, `${entry.id}.txt`))
      expect(onDisk.equals(full)).toBe(true)
    })

    it('cleans up temporary files and inserts no DB row when the source stream fails', async () => {
      const failing = Readable.from(
        (async function* () {
          yield Buffer.from('partial')
          throw new Error('stream failure')
        })()
      )
      await expect(
        createInternal(deps, {
          source: 'stream',
          stream: failing,
          name: 'broken',
          ext: 'bin',
          cleanupPolicy: 'manual'
        })
      ).rejects.toThrow('stream failure')
      expect(fileEntryService.listAllIds().size).toBe(0)
      expect(await readdir(filesDir)).toEqual([])
    })
  })

  describe('source: url', () => {
    let server: Server
    let baseUrl: string
    let routes: Map<string, { status: number; body: Buffer; type?: string }>

    beforeEach(async () => {
      routes = new Map()
      const http = await import('node:http')
      server = http.createServer((req, res) => {
        const route = routes.get(req.url ?? '/')
        if (!route) {
          res.statusCode = 404
          res.end('not found')
          return
        }
        res.statusCode = route.status
        if (route.type) res.setHeader('Content-Type', route.type)
        res.end(route.body)
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address() as { port: number }
      baseUrl = `http://127.0.0.1:${addr.port}`
    })

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    it('downloads to storage and derives name + ext from the URL path basename', async () => {
      routes.set('/photos/sunset.png', { status: 200, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })
      const entry = await createInternal(deps, {
        source: 'url',
        url: `${baseUrl}/photos/sunset.png` as never,
        cleanupPolicy: 'manual'
      })
      expect(entry.name).toBe('sunset')
      expect(entry.ext).toBe('png')
      if (entry.origin !== 'internal') throw new Error('expected internal entry')
      expect(entry.size).toBe(4)
      expect(entry.contentHash).toBe(hashContent(new Uint8Array([0x89, 0x50, 0x4e, 0x47])))
      // Verify the downloaded bytes ended up at the expected storage path.
      const physical = path.join(filesDir, `${entry.id}.png`)
      const buf = await readFile(physical)
      expect(Array.from(buf)).toEqual([0x89, 0x50, 0x4e, 0x47])
    })

    it('derives ext=null when the URL path has no recognisable extension', async () => {
      routes.set('/no-extension-here', { status: 200, body: Buffer.from('hi') })
      const entry = await createInternal(deps, {
        source: 'url',
        url: `${baseUrl}/no-extension-here` as never,
        cleanupPolicy: 'manual'
      })
      expect(entry.name).toBe('no-extension-here')
      expect(entry.ext).toBeNull()
    })

    it.each([
      { url: '/photo.PNG?token=secret', request: '/photo.PNG?token=secret', name: 'photo', ext: 'png' },
      { url: '/photo.png#preview.jpg', request: '/photo.png', name: 'photo', ext: 'png' },
      {
        url: '/photo.png?signature=a.b/c#preview.gif',
        request: '/photo.png?signature=a.b/c',
        name: 'photo',
        ext: 'png'
      },
      { url: '/download?filename=photo.png', request: '/download?filename=photo.png', name: 'download', ext: null },
      { url: '/download#photo.png', request: '/download', name: 'download', ext: null }
    ])('uses pathname metadata while downloading the full URL: $url', async ({ url, request, name, ext }) => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
      routes.set(request, { status: 200, body: bytes })
      const entry = await createInternal(deps, {
        source: 'url',
        url: UrlStringSchema.parse(`${baseUrl}${url}`),
        cleanupPolicy: 'manual'
      })
      expect(entry).toMatchObject({ name, ext, size: bytes.length, contentHash: hashContent(bytes) })
      expect(fileEntryService.getById(entry.id)).toMatchObject({ name, ext })
      const physical = path.join(filesDir, `${entry.id}${ext ? `.${ext}` : ''}`)
      expect(await readFile(physical)).toEqual(bytes)
    })

    it('strips only the final dot segment when the path contains multiple dots', async () => {
      // urlTail keeps the part before the LAST dot as the name; extWithoutDot
      // takes only the final segment as ext. So `foo.bar.baz` → name `foo.bar`, ext `baz`.
      routes.set('/foo.bar.baz', { status: 200, body: Buffer.from('hi') })
      const entry = await createInternal(deps, {
        source: 'url',
        url: `${baseUrl}/foo.bar.baz` as never,
        cleanupPolicy: 'manual'
      })
      expect(entry.name).toBe('foo.bar')
      expect(entry.ext).toBe('baz')
    })

    it('falls back to hostname when the URL path is empty', async () => {
      // URL like `http://example.com/` has pathname '/', whose split('/').pop()
      // is the empty string — urlTail then falls through to u.hostname.
      routes.set('/', { status: 200, body: Buffer.from('hi') })
      const entry = await createInternal(deps, {
        source: 'url',
        url: `${baseUrl}/` as never,
        cleanupPolicy: 'manual'
      })
      expect(entry.name).toBe('127.0.0.1')
      expect(entry.ext).toBeNull()
    })

    it('propagates the download error and writes no DB row when the server returns non-2xx', async () => {
      routes.set('/missing', { status: 404, body: Buffer.from('gone') })
      await expect(
        createInternal(deps, { source: 'url', url: `${baseUrl}/missing` as never, cleanupPolicy: 'manual' })
      ).rejects.toThrow()
      // No DB row should have been inserted.
      const all = await dbh.db.select().from((await import('@data/db/schemas/file')).fileEntryTable)
      expect(all).toHaveLength(0)
    })
  })

  describe('source: base64', () => {
    it('decodes data: URI, derives ext from mime, and writes content', async () => {
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]) // PNG magic
      const base64 = Buffer.from(bytes).toString('base64')
      const dataUri = `data:image/png;base64,${base64}` as `data:${string};base64,${string}`
      const entry = await createInternal(deps, { source: 'base64', data: dataUri, cleanupPolicy: 'manual' })
      expect(entry.origin).toBe('internal')
      if (entry.origin !== 'internal') throw new Error('expected internal entry')
      expect(entry.size).toBe(4)
      expect(entry.ext).toBe('png')
      expect(entry.name.length).toBeGreaterThan(0)
      expect(entry.contentHash).toBe(hashContent(bytes))
    })

    it('accepts base64 data: URIs with media type parameters', async () => {
      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
      const base64 = Buffer.from(bytes).toString('base64')
      const dataUri = `data:image/jpeg;name=foo;base64,${base64}` as `data:${string};base64,${string}`
      const entry = await createInternal(deps, {
        source: 'base64',
        data: dataUri,
        name: 'jpeg-with-params',
        cleanupPolicy: 'manual'
      })

      expect(entry.origin).toBe('internal')
      if (entry.origin !== 'internal') throw new Error('expected internal entry')
      expect(entry.name).toBe('jpeg-with-params')
      expect(entry.ext).toBe('jpg')
      expect(entry.size).toBe(bytes.length)
      const physical = path.join(filesDir, `${entry.id}.jpg`)
      const onDisk = await readFile(physical)
      expect(Buffer.from(onDisk).equals(Buffer.from(bytes))).toBe(true)
    })
  })

  describe('source: path', () => {
    it('hashes the copied physical file', async () => {
      const source = path.join(tmp, 'source.txt')
      await writeFile(source, 'copied content')
      const entry = await createInternal(deps, {
        source: 'path',
        path: source as AbsoluteFilePath,
        cleanupPolicy: 'manual'
      })
      if (entry.origin !== 'internal') throw new Error('expected internal entry')
      expect(entry.contentHash).toBe(hashContent('copied content'))
    })
  })

  describe('ensureExternal DanglingCache wiring', () => {
    it('propagates findCaseInsensitivePeers errors instead of silently falling through to create()', async () => {
      // Re-wrapping the peer SELECT in try/catch swallows the error one frame
      // earlier than the imminent INSERT failure, masking the real cause.
      // This assertion fails the moment that try/catch comes back.
      const file = path.join(tmp, 'peer-probe-fail.txt')
      await writeFile(file, 'x')
      const probeErr = new Error('peer SELECT boom')
      vi.spyOn(fileEntryService, 'findCaseInsensitivePeers').mockImplementationOnce(() => {
        throw probeErr
      })
      await expect(
        ensureExternal(deps, { externalPath: file as AbsoluteFilePath, cleanupPolicy: 'manual' })
      ).rejects.toBe(probeErr)
    })
  })

  describe('ensureExternal case-collision policy (M2: functional unique index + fs.realpath)', () => {
    // Background: `fe_external_path_lower_unique_idx` enforces case-insensitive
    // uniqueness on `externalPath` at the DB layer. Application-side, the
    // collision is disambiguated up front via `fs.realpath` so we never
    // attempt an INSERT we know will fail with SQLITE_CONSTRAINT.
    //
    // Two FS classes exercise different branches: macOS APFS / Windows NTFS
    // (case-insensitive default) where `A.txt` and `a.txt` resolve to the
    // same on-disk entry, vs Linux ext4 (case-sensitive) where they are
    // genuinely different files.

    it.skipIf(process.platform === 'linux')(
      'reuses the peer when fs.realpath confirms case-different paths are the same FS entity (macOS/win case-insensitive default)',
      { tags: ['native/windows', 'native/macos'] },
      async () => {
        const upper = path.join(tmp, 'COLLIDE.txt')
        const lower = path.join(tmp, 'collide.txt')
        // On a case-insensitive FS the single writeFile produces a file whose
        // on-disk canonical case is whatever the FS recorded (typically
        // mirrors the first write). Both inputs resolve to that same on-disk
        // form via fs.realpath, so the second ensureExternal hits the byte-
        // exact miss, finds the first as a case-insensitive peer, realpaths
        // both to the same string, and returns the existing entry.
        await writeFile(upper, 'x')
        const first = await ensureExternal(deps, { externalPath: upper as AbsoluteFilePath, cleanupPolicy: 'manual' })
        const second = await ensureExternal(deps, { externalPath: lower as AbsoluteFilePath, cleanupPolicy: 'manual' })
        expect(second.id).toBe(first.id)
      }
    )

    it.skipIf(process.platform === 'linux')(
      'inserts instead of failing when a concurrent cleanup reclaims the peer during realpath',
      { tags: ['native/windows', 'native/macos'] },
      async () => {
        // The peer lookup is synchronous, but `resolveCaseCollisionPeer` awaits
        // fs.realpath — that yield lets the cleanup pass reclaim the peer, whose
        // shape (auto policy, zero refs, past grace) is precisely its target.
        // `ensureExternal` is contracted to *ensure an entry exists*, so losing
        // that race must fall through to the insert, not reject an add-to-library.
        const upper = path.join(tmp, 'RACE.txt')
        const lower = path.join(tmp, 'race.txt')
        await writeFile(upper, 'x')
        const first = await ensureExternal(deps, {
          externalPath: upper as AbsoluteFilePath,
          cleanupPolicy: 'delete_when_unreferenced'
        })

        // Delete the row as the peers are handed back: by the time the awaited
        // realpath resolves and the peer is re-read, it is genuinely gone — the
        // same state a real interleaved cleanup pass would leave behind.
        const findPeers = fileEntryService.findCaseInsensitivePeers.bind(fileEntryService)
        vi.spyOn(fileEntryService, 'findCaseInsensitivePeers').mockImplementationOnce((canonical) => {
          const peers = findPeers(canonical)
          fileEntryService.delete(first.id)
          return peers
        })

        const second = await ensureExternal(deps, {
          externalPath: lower as AbsoluteFilePath,
          cleanupPolicy: 'delete_when_unreferenced'
        })
        expect(second.id).not.toBe(first.id)
        expect(fileEntryService.findById(second.id)).not.toBeNull()
      }
    )

    // oxlint-disable-next-line native-platform/explicit-tags -- Linux CI covers this Linux-only case.
    it.runIf(process.platform === 'linux')(
      'throws when two case-different paths refer to genuinely distinct files (linux ext4 case-sensitive)',
      async () => {
        const upper = path.join(tmp, 'COLLIDE.txt')
        const lower = path.join(tmp, 'collide.txt')
        await writeFile(upper, 'A')
        await writeFile(lower, 'a')
        await ensureExternal(deps, { externalPath: upper as AbsoluteFilePath, cleanupPolicy: 'manual' })
        await expect(
          ensureExternal(deps, { externalPath: lower as AbsoluteFilePath, cleanupPolicy: 'manual' })
        ).rejects.toThrow(/case-collision/i)
      }
    )

    // oxlint-disable-next-line native-platform/explicit-tags -- Linux CI covers this Linux-only case.
    it.runIf(process.platform === 'linux')(
      'throws when the case-collision peer is dangling (linux-only — case-insensitive FS would fold the peer onto the real file)',
      async () => {
        // Insert a phantom external row directly: its externalPath does NOT
        // exist on disk, so realpath ENOENTs and no FS-entity reuse is
        // possible. On case-insensitive filesystems (macOS APFS default,
        // NTFS default) the FS folds the peer's case-different path onto
        // the existing on-disk file's inode, so realpath succeeds and the
        // "dangling" scenario is unreachable — only Linux ext4 (and
        // case-sensitive APFS volumes, which the runner doesn't have)
        // expose it.
        const { fileEntryTable } = await import('@data/db/schemas/file')
        const realFile = path.join(tmp, 'real.txt')
        await writeFile(realFile, 'x')
        const phantomCaseDifferent = path.join(tmp, 'REAL.txt') // not on disk
        await dbh.db.insert(fileEntryTable).values({
          id: '019606a0-0000-7000-8000-aaaaaaaaaaaa',
          origin: 'external',
          name: 'REAL',
          ext: 'txt',
          size: null,
          externalPath: phantomCaseDifferent,
          deletedAt: null,
          createdAt: Date.now(),
          updatedAt: Date.now()
        })
        await expect(
          ensureExternal(deps, { externalPath: realFile as AbsoluteFilePath, cleanupPolicy: 'manual' })
        ).rejects.toThrow(/case-collision/i)
      }
    )

    it.skipIf(process.platform === 'linux')(
      'upgrades delete_when_unreferenced to manual through the case-collision peer reuse path',
      { tags: ['native/windows', 'native/macos'] },
      async () => {
        const upper = path.join(tmp, 'UPGRADE.txt')
        const lower = path.join(tmp, 'upgrade.txt')
        await writeFile(upper, 'x')
        const first = await ensureExternal(deps, {
          externalPath: upper as AbsoluteFilePath,
          cleanupPolicy: 'delete_when_unreferenced'
        })
        expect(first.cleanupPolicy).toBe('delete_when_unreferenced')
        const second = await ensureExternal(deps, { externalPath: lower as AbsoluteFilePath, cleanupPolicy: 'manual' })
        expect(second.id).toBe(first.id)
        expect(second.cleanupPolicy).toBe('manual')
      }
    )

    it.skipIf(process.platform === 'linux')(
      'does not downgrade manual to delete_when_unreferenced through the case-collision peer reuse path',
      { tags: ['native/windows', 'native/macos'] },
      async () => {
        const upper = path.join(tmp, 'NODOWNGRADE.txt')
        const lower = path.join(tmp, 'nodowngrade.txt')
        await writeFile(upper, 'x')
        const first = await ensureExternal(deps, { externalPath: upper as AbsoluteFilePath, cleanupPolicy: 'manual' })
        expect(first.cleanupPolicy).toBe('manual')
        const second = await ensureExternal(deps, {
          externalPath: lower as AbsoluteFilePath,
          cleanupPolicy: 'delete_when_unreferenced'
        })
        expect(second.id).toBe(first.id)
        expect(second.cleanupPolicy).toBe('manual')
      }
    )
  })

  describe('ensureExternal byte-faithful derivation', () => {
    // `externalPath` is stored byte-faithful — `canonicalizeFilePath` does NOT
    // Unicode-normalize, so an NFD-named file keeps its NFD bytes end to end:
    // the stored path reaches the real file on every filesystem (including
    // Linux ext4, where an NFC-rewritten path would ENOENT), and `name`/`ext`
    // are derived from that byte-faithful path, not folded to NFC. Runs on all
    // platforms: the byte-faithful path matches the on-disk bytes everywhere.
    it('derives name/ext from the byte-faithful canonical path (NFD stays NFD, no NFC fold)', async () => {
      // ASCII \u escapes (not raw accented literals) so formatter/editor tooling
      // cannot silently re-normalize the NFD form and turn this into a tautology.
      const nfdName = 'qu\u0065\u0301' // q, u, e, combining acute -> NFD
      const nfcName = 'qu\u00E9' // q, u, e-precomposed -> NFC
      expect(nfdName).not.toBe(nfcName) // byte-distinct strings
      expect(nfdName.normalize('NFC')).toBe(nfcName)

      const file = path.join(tmp, `${nfdName}.txt`)
      await writeFile(file, 'x')
      const entry = await ensureExternal(deps, {
        externalPath: AbsoluteFilePathSchema.parse(file),
        cleanupPolicy: 'manual'
      })

      if (entry.origin !== 'external') throw new Error('expected external entry')
      // The stored externalPath is byte-faithful — the exact NFD bytes we passed,
      // NOT folded to NFC.
      const canonical = entry.externalPath
      expect(canonical).toBe(file)
      expect(canonical).not.toBe(file.normalize('NFC'))
      // name derives from the byte-faithful (NFD) basename, not an NFC fold.
      expect(entry.name).toBe(nfdName)
      expect(entry.name).not.toBe(nfcName)
      // Round-trip equality through path.basename holds byte-for-byte.
      expect(path.basename(canonical, '.txt')).toBe(entry.name)
    })
  })

  describe('cleanupPolicy', () => {
    it('persists the caller-supplied cleanupPolicy', async () => {
      const entry = await createInternal(deps, {
        source: 'bytes',
        data: new TextEncoder().encode('x'),
        name: 'gc-probe',
        ext: 'txt',
        cleanupPolicy: 'delete_when_unreferenced'
      })
      expect(entry.cleanupPolicy).toBe('delete_when_unreferenced')
    })

    it('ensureExternal reuse upgrades delete_when_unreferenced to manual but never downgrades', async () => {
      const extPath = path.join(tmp, 'cleanup-policy.txt') as AbsoluteFilePath
      await writeFile(extPath, 'x')
      const first = await ensureExternal(deps, { externalPath: extPath, cleanupPolicy: 'delete_when_unreferenced' })
      expect(first.cleanupPolicy).toBe('delete_when_unreferenced')
      const upgraded = await ensureExternal(deps, { externalPath: extPath, cleanupPolicy: 'manual' })
      expect(upgraded.id).toBe(first.id)
      expect(upgraded.cleanupPolicy).toBe('manual')
      const notDowngraded = await ensureExternal(deps, {
        externalPath: extPath,
        cleanupPolicy: 'delete_when_unreferenced'
      })
      expect(notDowngraded.cleanupPolicy).toBe('manual')
    })
  })
})
