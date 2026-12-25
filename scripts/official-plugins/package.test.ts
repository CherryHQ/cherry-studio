import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import type * as Fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { packageDirectory, verifyPackage } from './package'
import { generateSchemas } from './schemas'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>()
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) }
})

function fixture() {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'official-plugin-'))
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }))
  const build = join(dir, 'build')
  const out = join(dir, 'out')
  const root = join(build, 'com.cherryai.studio')
  mkdirSync(join(root, 'ui'), { recursive: true })
  mkdirSync(join(root, 'server'))
  writeFileSync(join(build, 'plugin.json'), generateSchemas().get('examples/github.json')!)
  for (const part of ['server', 'ui'])
    writeFileSync(join(root, part, 'index.mjs'), 'throw new Error("unexpected module execution"); export default {}')
  return { dir, build, out, root }
}

describe('package directory', () => {
  it.each(['.', 'releases', 'nested/releases'])(
    'rejects output inside the build at %s before writing',
    async (suffix) => {
      const { build } = fixture()
      const output = join(build, suffix)
      await expect(packageDirectory(build, output)).rejects.toThrow(
        'Output directory must be outside the build directory'
      )
      expect(readdirSync(build).sort()).toEqual(['com.cherryai.studio', 'plugin.json'])
    }
  )

  it.each([false, true])('rejects nested output through a directory alias (existing=%s)', async (existing) => {
    const { build, out } = fixture()
    symlinkSync(build, out, 'junction')
    if (existing) mkdirSync(join(build, 'releases'))
    await expect(packageDirectory(build, join(out, 'releases'))).rejects.toThrow(
      'Output directory must be outside the build directory'
    )
    expect(readdirSync(build).sort()).toEqual(
      existing ? ['com.cherryai.studio', 'plugin.json', 'releases'] : ['com.cherryai.studio', 'plugin.json']
    )
  })

  it('accepts an output alias pointing outside the build tree', async () => {
    const { build, out } = fixture()
    mkdirSync(out)
    const alias = out + '-alias'
    symlinkSync(out, alias, 'junction')
    const packed = await packageDirectory(build, join(alias, 'releases'))
    expect(verifyPackage(packed.path).integrity).toBe(packed.integrity)
    expect(existsSync(join(out, 'releases/package.tgz'))).toBe(true)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- This fixture needs POSIX link resolution before '..'.
  it.skipIf(process.platform === 'win32')(
    'rejects output whose lexical parent traversal changes its destination',
    async () => {
      const { build, out } = fixture()
      mkdirSync(join(out, 'deep'), { recursive: true })
      mkdirSync(join(out, 'build'))
      mkdirSync(join(build, 'releases'))
      const link = build + '-link'
      symlinkSync(join(out, 'deep'), link, 'junction')
      await expect(packageDirectory(build, link + '/../build/releases')).rejects.toThrow('without ambiguous links')
      expect(readdirSync(join(build, 'releases'))).toEqual([])
      expect(existsSync(join(out, 'build/releases'))).toBe(false)
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- POSIX resolves symlinks before parent traversal.
  it.skipIf(process.platform === 'win32')('does not publish through a dangling directory alias', async () => {
    const { build, out } = fixture()
    const link = build + '-link'
    symlinkSync(join(build, 'removed'), link, 'dir')
    await expect(packageDirectory(build, link + '/../out')).rejects.toThrow('ENOENT')
    expect(existsSync(out)).toBe(false)
    expect(readdirSync(build).sort()).toEqual(['com.cherryai.studio', 'plugin.json'])
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Windows resolves '..' before checking path components.
  it.skipIf(process.platform === 'win32').each(['', 'missing/../'])(
    'rejects parent traversal through a regular file after "%s"',
    async (prefix) => {
      const { dir, build, out } = fixture()
      const marker = join(dir, 'marker')
      writeFileSync(marker, 'keep')
      await expect(packageDirectory(build, dir + '/' + prefix + 'marker/../out')).rejects.toThrow()
      expect(readFileSync(marker, 'utf8')).toBe('keep')
      expect(existsSync(join(dir, 'missing'))).toBe(false)
      expect(existsSync(out)).toBe(false)
    }
  )

  it('packs to a missing nested directory after traversing a real directory', async () => {
    const { build, out } = fixture()
    const packed = await packageDirectory(build, build + '/../out/releases')
    expect(packed.path).toBe(join(out, 'releases/package.tgz'))
    expect(verifyPackage(packed.path).integrity).toBe(packed.integrity)
  })

  it('returns the caller-relative release path for a separate output directory', async () => {
    const { build, out } = fixture()
    const output = relative(process.cwd(), out)
    const packed = await packageDirectory(build, output)
    expect(packed.path).toBe(join(output, 'package.tgz'))
    expect(verifyPackage(packed.path).integrity).toBe(packed.integrity)
  })

  it('packs an app whose first tar header splits the npm path across fields', async () => {
    const { build, out, root } = fixture()
    const name = 'a'.repeat(70) + '.html'
    mkdirSync(join(root, 'apps'))
    writeFileSync(join(root, 'apps', name), '<main />')
    const packed = await packageDirectory(build, out)
    expect(verifyPackage(packed.path).inventory.map((item) => item.path)).toContain('com.cherryai.studio/apps/' + name)
  })

  it('packs a finished UI without a package manager on PATH and never executes it', async () => {
    const { build, out, root } = fixture()
    rmSync(join(root, 'server'), { recursive: true })
    writeFileSync(join(build, 'plugin.json'), generateSchemas().get('examples/minimal.json')!)
    vi.stubEnv('PATH', '')
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const packed = await packageDirectory(build, out)
    expect(verifyPackage(packed.path).inventory.map((item) => item.path)).toEqual([
      'com.cherryai.studio/ui/index.mjs',
      'plugin.json'
    ])
  })

  it('returns a verified inventory, preserves existing releases and rejects a changed digest', async () => {
    const { build, out, root } = fixture()
    const packed = await packageDirectory(build + '/.', out)
    const filename = 'package.tgz'
    expect(packed.path).toBe(join(out, filename))
    const data = readFileSync(packed.path)
    const digest = 'sha512-' + createHash('sha512').update(data).digest('base64')
    expect(verifyPackage(packed.path, digest)).toEqual({
      integrity: digest,
      inventory: ['com.cherryai.studio/server/index.mjs', 'com.cherryai.studio/ui/index.mjs', 'plugin.json'].map(
        (path) => {
          const bytes = readFileSync(join(build, path))
          return { path, length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
        }
      )
    })
    expect(() => verifyPackage(packed.path, '0'.repeat(64))).toThrow('integrity mismatch')
    writeFileSync(join(root, 'ui', 'index.mjs'), 'export default 0')
    await expect(packageDirectory(build, out)).rejects.toThrow('EEXIST')
    expect(readFileSync(packed.path)).toEqual(data)
  })

  it.each(['/', '/.'])('rejects a linked build root ending in %s', async (suffix) => {
    const { build, out } = fixture()
    const link = build + '-link'
    symlinkSync(build, link, 'junction')
    await expect(packageDirectory(link + suffix, out)).rejects.toThrow('without links')
    expect(existsSync(out)).toBe(false)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- This fixture needs POSIX link resolution before '..'.
  it.skipIf(process.platform === 'win32')('rejects a root that would read files from a different tree', async () => {
    const { build, out } = fixture()
    const other = join(build + '-other', 'build')
    cpSync(build, other, { recursive: true })
    writeFileSync(join(other, 'com.cherryai.studio/ui/index.mjs'), 'export default 1')
    const link = build + '-link'
    symlinkSync(other, link, 'junction')
    await expect(packageDirectory(link + '/../build', out)).rejects.toThrow('without links')
    expect(existsSync(out)).toBe(false)
  })

  it('keeps partial writes out of the release path and allows a retry', async () => {
    const { build, out } = fixture()
    const fs = await vi.importActual<typeof Fs>('node:fs')
    const writer = vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
      if (typeof path !== 'string' || !path.startsWith(out)) return fs.writeFileSync(path, data, options)
      fs.writeFileSync(path, Buffer.alloc(10), options)
      throw new Error('ENOSPC')
    })
    await expect(packageDirectory(build, out)).rejects.toThrow('ENOSPC')
    writer.mockImplementation(fs.writeFileSync)
    expect(readdirSync(out)).toEqual([])
    const packed = await packageDirectory(build, out)
    expect(verifyPackage(packed.path).integrity).toBe(packed.integrity)
  })

  it('rejects a linked build directory before writing any package', async () => {
    const { build, out, root } = fixture()
    const ui = join(root, 'ui')
    rmSync(ui, { recursive: true })
    symlinkSync(join(root, 'server'), ui, 'junction')
    await expect(packageDirectory(build, out)).rejects.toThrow('regular file')
    expect(existsSync(out)).toBe(false)
  })
})
