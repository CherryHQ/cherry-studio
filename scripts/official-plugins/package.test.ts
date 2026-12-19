import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import type * as Fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { packageDirectory, verifyPackage } from './package'
import { generateSchemas } from './schemas'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>()
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) }
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'official-plugin-'))
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }))
  const build = join(dir, 'build')
  const out = join(dir, 'out')
  const root = join(build, 'com.cherryai.studio')
  mkdirSync(join(root, 'ui'), { recursive: true })
  mkdirSync(join(root, 'server'))
  writeFileSync(join(build, 'plugin.json'), generateSchemas().get('examples/github.json')!)
  for (const part of ['server', 'ui'])
    writeFileSync(join(root, part, 'index.mjs'), 'throw new Error("unexpected module execution")')
  return { build, out, root }
}

describe('package directory', () => {
  it('returns a verified inventory, preserves existing releases and rejects a changed digest', () => {
    const { build, out, root } = fixture()
    const packed = packageDirectory(build + '/.', out)
    const filename = 'cherry.github-1.0.0.cherry'
    expect(packed.path).toBe(join(out, filename))
    const data = readFileSync(packed.path)
    const digest = createHash('sha256').update(data).digest('hex')
    expect(verifyPackage(packed.path, digest)).toEqual({
      fileName: filename,
      sha256: packed.sha256,
      inventory: packed.inventory
    })
    expect(() => verifyPackage(packed.path, '0'.repeat(64))).toThrow('SHA-256 mismatch')
    writeFileSync(join(root, 'ui', 'index.mjs'), 'export default 0')
    expect(() => packageDirectory(build, out)).toThrow('EEXIST')
    expect(readFileSync(packed.path)).toEqual(data)
  })

  it.each(['/', '/.'])('rejects a linked build root ending in %s', (suffix) => {
    const { build, out } = fixture()
    const link = build + '-link'
    symlinkSync(build, link, 'junction')
    expect(() => packageDirectory(link + suffix, out)).toThrow('without links')
    expect(existsSync(out)).toBe(false)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- This fixture needs POSIX link resolution before '..'.
  it.skipIf(process.platform === 'win32')('rejects a root that would read files from a different tree', () => {
    const { build, out } = fixture()
    const other = join(build + '-other', 'build')
    cpSync(build, other, { recursive: true })
    writeFileSync(join(other, 'com.cherryai.studio/ui/index.mjs'), 'export default 1')
    const link = build + '-link'
    symlinkSync(other, link, 'junction')
    expect(() => packageDirectory(link + '/../build', out)).toThrow('without links')
    expect(existsSync(out)).toBe(false)
  })

  it('keeps partial writes out of the release path and allows a retry', async () => {
    const { build, out } = fixture()
    const fs = await vi.importActual<typeof Fs>('node:fs')
    vi.mocked(writeFileSync).mockImplementationOnce((path, _data, options) => {
      fs.writeFileSync(path, Buffer.alloc(10), options)
      throw new Error('ENOSPC')
    })
    expect(() => packageDirectory(build, out)).toThrow('ENOSPC')
    expect(readdirSync(out)).toEqual([])
    const packed = packageDirectory(build, out)
    expect(verifyPackage(packed.path).sha256).toBe(packed.sha256)
  })

  it('rejects a linked build directory before writing any package', () => {
    const { build, out, root } = fixture()
    const ui = join(root, 'ui')
    rmSync(ui, { recursive: true })
    symlinkSync(join(root, 'server'), ui, 'junction')
    expect(() => packageDirectory(build, out)).toThrow('regular file')
    expect(existsSync(out)).toBe(false)
  })
})
