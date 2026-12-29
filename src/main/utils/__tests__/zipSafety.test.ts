import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { crc32 } from 'node:zlib'

import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'

import {
  assertDirectoryWithinLimits,
  assertNoFoldedPathCollisions,
  assertZipEntriesWithin,
  extractSafeZip
} from '../zipSafety'

// C4 (mcp-services-1): node-stream-zip writes each entry at path.join(baseDir, name)
// with no containment check, so an archive crafted with a `../` entry could
// overwrite files outside the extraction dir. The guard must reject before extraction.
describe('assertZipEntriesWithin', () => {
  const baseDir = path.join('/', 'tmp', 'extract')

  // Skip on Windows — path separator / resolution semantics differ.
  const testFn = process.platform === 'win32' ? it.skip : it

  testFn('accepts entries nested inside the base dir', () => {
    expect(() => assertZipEntriesWithin(['manifest.json', 'server/index.js', 'assets/icon.png'], baseDir)).not.toThrow()
  })

  testFn('accepts the base dir itself (directory entries)', () => {
    expect(() => assertZipEntriesWithin(['.'], baseDir)).not.toThrow()
  })

  testFn('rejects a parent-traversal entry', () => {
    expect(() => assertZipEntriesWithin(['../escape.txt'], baseDir)).toThrow('zip-slip')
  })

  testFn('rejects a deep traversal entry mixed with safe entries', () => {
    expect(() => assertZipEntriesWithin(['manifest.json', '../../../etc/cron.d/evil'], baseDir)).toThrow('zip-slip')
  })

  testFn('rejects an absolute-path entry', () => {
    expect(() => assertZipEntriesWithin(['/etc/passwd'], baseDir)).toThrow('zip-slip')
  })

  testFn('rejects a sibling-prefix entry that is not actually nested', () => {
    // `/tmp/extract_evil` shares the base string prefix but is not within the base dir.
    expect(() => assertZipEntriesWithin(['../extract_evil/x'], baseDir)).toThrow('zip-slip')
  })
})

function storedZip(entries: readonly (readonly [name: string, content: string])[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name)
    const dataBuf = Buffer.from(content)
    const crc = crc32(dataBuf)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    locals.push(local, nameBuf, dataBuf)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(dataBuf.length, 20)
    cd.writeUInt32LE(dataBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)
    offset += local.length + nameBuf.length + dataBuf.length
  }
  const centralBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

describe('assertNoFoldedPathCollisions', () => {
  it('rejects exact duplicate entry paths', () => {
    expect(() => assertNoFoldedPathCollisions(['skills/demo/SKILL.md', 'skills/demo/SKILL.md'], 'Skill')).toThrow(
      'collide'
    )
  })
})

describe('extractSafeZip & assertDirectoryWithinLimits', () => {
  const tempDirs: string[] = []
  const makeTemp = (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('extracts valid archives and rejects archives over entry or byte limits', async () => {
    const workDir = makeTemp('zip-safety-test-')
    const zip = new JSZip()
    zip.file('plugin.json', '{"name":"demo","version":"1.0.0"}')
    zip.file('skills/demo/SKILL.md', '---\nname: demo\n---\n')
    const zipPath = path.join(workDir, 'valid.zip')
    fs.writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

    const extractDir = path.join(workDir, 'out')
    await extractSafeZip(zipPath, extractDir, { maxArchiveBytes: 4096, maxEntries: 10, subject: 'Plugin' })
    expect(fs.existsSync(path.join(extractDir, 'plugin.json'))).toBe(true)

    await expect(
      extractSafeZip(zipPath, path.join(workDir, 'too-small'), {
        maxArchiveBytes: 10,
        maxEntries: 10,
        subject: 'Plugin'
      })
    ).rejects.toThrow(/over the 10-byte limit/)

    await expect(
      extractSafeZip(zipPath, path.join(workDir, 'too-many'), {
        maxArchiveBytes: 4096,
        maxEntries: 1,
        subject: 'Skill'
      })
    ).rejects.toThrow(/over the 1-entry limit/)
  })

  it('rejects archives with duplicate entry names before extracting', async () => {
    const workDir = makeTemp('zip-duplicate-test-')
    const zipPath = path.join(workDir, 'duplicate.zip')
    fs.writeFileSync(
      zipPath,
      storedZip([
        ['SKILL.md', 'first'],
        ['SKILL.md', 'second']
      ])
    )
    const extractDir = path.join(workDir, 'out')

    await expect(
      extractSafeZip(zipPath, extractDir, { maxArchiveBytes: 4096, maxEntries: 10, subject: 'Skill' })
    ).rejects.toThrow(/duplicate|collide/)
    expect(fs.existsSync(path.join(extractDir, 'SKILL.md'))).toBe(false)
  })

  it('accepts a unique root __proto__ entry instead of reporting a duplicate', async () => {
    const workDir = makeTemp('zip-proto-entry-test-')
    const zipPath = path.join(workDir, 'proto.zip')
    fs.writeFileSync(
      zipPath,
      storedZip([
        ['__proto__', 'payload'],
        ['SKILL.md', 'body']
      ])
    )
    const extractDir = path.join(workDir, 'out')

    await extractSafeZip(zipPath, extractDir, { maxArchiveBytes: 4096, maxEntries: 10, subject: 'Skill' })
    expect(fs.existsSync(path.join(extractDir, 'SKILL.md'))).toBe(true)
  })

  it('enforces directory byte and file limits while respecting ignoreNames', async () => {
    const dir = makeTemp('dir-limits-test-')
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.git', 'ignored.bin'), Buffer.alloc(1024))
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello')
    fs.writeFileSync(path.join(dir, 'b.txt'), 'world!')

    await expect(
      assertDirectoryWithinLimits(dir, {
        maxBytes: 100,
        maxFiles: 5,
        subject: 'Plugin',
        ignoreNames: new Set(['.git'])
      })
    ).resolves.toBeUndefined()

    await expect(
      assertDirectoryWithinLimits(dir, {
        maxBytes: 10,
        maxFiles: 5,
        subject: 'Skill',
        ignoreNames: new Set(['.git'])
      })
    ).rejects.toThrow(/Skill holds 11 bytes, over the 10-byte limit/)

    await expect(
      assertDirectoryWithinLimits(dir, {
        maxBytes: 100,
        maxFiles: 1,
        subject: 'Skill',
        ignoreNames: new Set(['.git'])
      })
    ).rejects.toThrow(/Skill holds 2 files, over the 1-file limit/)
  })
})
