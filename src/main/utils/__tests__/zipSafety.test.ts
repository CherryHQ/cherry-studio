import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'

import { assertDirectoryWithinLimits, assertZipEntriesWithin, extractSafeZip } from '../zipSafety'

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

  it('rejects an archive whose file names are in a legacy code page instead of dropping entries', async () => {
    const workDir = makeTemp('zip-safety-test-')
    // Windows zip tools on zh-CN write GBK names (中文, 测试) without the UTF-8 flag or a Unicode
    // path field; ASCII placeholders keep JSZip from adding either, and it writes a string as raw bytes.
    const gbkNames: Record<string, number[]> = {
      'references/a.md': [0xd6, 0xd0, 0xce, 0xc4],
      'references/b.md': [0xb2, 0xe2, 0xca, 0xd4]
    }
    const zip = new JSZip()
    zip.file('SKILL.md', '---\nname: demo\n---\n')
    zip.file('references/a.md', 'A')
    zip.file('references/b.md', 'B')
    const zipPath = path.join(workDir, 'gbk.zip')
    fs.writeFileSync(
      zipPath,
      await zip.generateAsync({
        type: 'nodebuffer',
        encodeFileName: (name) => (gbkNames[name] ? `references/${String.fromCharCode(...gbkNames[name])}.md` : name)
      })
    )

    const extractDir = path.join(workDir, 'out')
    await expect(
      extractSafeZip(zipPath, extractDir, { maxArchiveBytes: 4096, maxEntries: 10, subject: 'Skill' })
    ).rejects.toThrow(/not valid UTF-8/)
    expect(fs.existsSync(extractDir)).toBe(false)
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
