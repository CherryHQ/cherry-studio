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

import { npmFixture } from '../../src/main/features/plugins/__tests__/npmFixture'
import { inspectReleaseArchive, packageDirectory, verifyPackage } from './package'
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
  mkdirSync(join(root, 'server'), { recursive: true })
  writeFileSync(join(build, 'plugin.json'), generateSchemas().get('examples/minimal.json')!)
  writeFileSync(join(root, 'server/index.mjs'), 'throw new Error("unexpected module execution"); export default {}')
  function independentArchive(...extra: string[]) {
    const files = ['plugin.json', 'com.cherryai.studio/server/index.mjs', ...extra]
    const bytes = npmFixture(new Map(files.map((name) => [name, readFileSync(join(build, name))])))
    const path = join(dir, 'independent.tgz')
    writeFileSync(path, bytes)
    return path
  }
  return { build, out, root, independentArchive }
}

it('packs compatible extensions without executing the entry and rejects impossible engines before publication', async () => {
  const { build, out } = fixture()
  const path = join(build, 'plugin.json')
  const root = JSON.parse(readFileSync(path, 'utf8'))
  const extension = root.extensions['com.cherryai.studio']
  extension.$schema = extension.$schema.replace(/schema-v[\d.]+/, 'schema-v1.0.1')
  root.extensions['org.example.plugin'] = { label: 'My plugin' }
  extension.engines.sdk = '>=3 <2'
  writeFileSync(path, JSON.stringify(root))
  await expect(packageDirectory(build, out)).rejects.toThrow('/engines/sdk')
  extension.engines.sdk = '^1'
  writeFileSync(path, JSON.stringify(root))
  const result = await packageDirectory(build, out)
  expect(inspectReleaseArchive(readFileSync(result.path), result.integrity).manifest.pluginId).toBe(root.name)
})

it('rejects packaging plugins whose engines.sdk is below the minimum SDK for requested hostAccess', async () => {
  const { build, out } = fixture()
  const path = join(build, 'plugin.json')
  const root = JSON.parse(readFileSync(path, 'utf8'))
  const extension = root.extensions['com.cherryai.studio']
  extension.hostAccess = ['agent.context.provide', 'model.generate']
  extension.engines.sdk = '^1.0.0'
  writeFileSync(path, JSON.stringify(root))
  await expect(packageDirectory(build, out)).rejects.toThrow(/\/engines\/sdk.*1\.1\.0.*model\.generate/)

  extension.engines.sdk = '^1.1.0'
  writeFileSync(path, JSON.stringify(root))
  const packed = await packageDirectory(build, out)
  expect(verifyPackage(packed.path, packed.integrity).integrity).toBe(packed.integrity)
})

describe('package directory', () => {
  it('accepts one official page and rejects per-route HTML in builds and independent archives', async () => {
    const { build, out, root, independentArchive } = fixture()
    mkdirSync(join(root, 'apps'))
    writeFileSync(join(root, 'apps/index.html'), '<main />')
    const packed = await packageDirectory(build, out)
    expect(verifyPackage(packed.path).inventory.map((item) => item.path)).toContain(
      'com.cherryai.studio/apps/index.html'
    )
    writeFileSync(join(root, 'apps/detail.html'), '<aside />')
    const path = independentArchive('com.cherryai.studio/apps/index.html', 'com.cherryai.studio/apps/detail.html')
    expect(() => verifyPackage(path)).toThrow('Invalid package path')
    await expect(packageDirectory(build, out)).rejects.toThrow('Invalid package path')
  })

  it('packs an asset whose first tar header splits the npm path across fields', async () => {
    const { build, out, root } = fixture()
    const name = 'a'.repeat(70) + '.svg'
    mkdirSync(join(root, 'assets'))
    writeFileSync(join(root, 'assets', name), '<svg />')
    const packed = await packageDirectory(build, out)
    expect(verifyPackage(packed.path).inventory.map((item) => item.path)).toContain(
      'com.cherryai.studio/assets/' + name
    )
  })

  it('packs a finished server without a package manager on PATH and never executes it', async () => {
    const { build, out } = fixture()
    vi.stubEnv('PATH', '')
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const packed = await packageDirectory(build, out)
    expect(verifyPackage(packed.path).inventory.map((item) => item.path)).toEqual([
      'com.cherryai.studio/server/index.mjs',
      'plugin.json'
    ])
  })

  it.each([
    ['import React from "react"; export default React', 'Unexpected external import'],
    ['export default import("./lazy.mjs")', 'Unexpected dynamic import'],
    ['await (Promise.resolve()); export default {}', 'Unsupported top-level await'],
    ['const x = 1; export {x}', 'Missing default plugin export']
  ])('rejects incompatible server modules at both package boundaries (%s)', async (source, reason) => {
    const { build, out, root, independentArchive } = fixture()
    writeFileSync(join(root, 'server/index.mjs'), source)
    await expect(packageDirectory(build, out)).rejects.toThrow(reason)
    expect(existsSync(out)).toBe(false)

    const path = independentArchive()
    expect(() => verifyPackage(path)).toThrow(reason)
  })

  it('rejects missing server SDK exports at both package boundaries', async () => {
    const { build, out, root, independentArchive } = fixture()
    writeFileSync(
      join(root, 'server/index.mjs'),
      'import { absent } from "@cherrystudio/plugin-sdk/server"; export default absent'
    )
    await expect(packageDirectory(build, out)).rejects.toThrow('Missing host export')
    expect(existsSync(out)).toBe(false)

    const path = independentArchive()
    expect(() => verifyPackage(path)).toThrow('Missing host export')
  })

  it.each([
    ['ui/index.mjs', 'export default {}'],
    ['ui/styles.css', 'button {}']
  ])('rejects undeclared renderer content at both package boundaries: %s', async (name, source) => {
    const reason = 'Invalid package path'
    const { build, out, root, independentArchive } = fixture()
    mkdirSync(join(root, 'ui'))
    writeFileSync(join(root, name), source)
    const path = independentArchive('com.cherryai.studio/' + name)
    expect(() => verifyPackage(path)).toThrow(reason)
    await expect(packageDirectory(build, out)).rejects.toThrow(reason)
    expect(existsSync(out)).toBe(false)
  })

  it.each([
    { native: { server: './com.cherryai.studio/server/index.mjs', ui: './com.cherryai.studio/ui/index.mjs' } },
    { contributes: { mcpServers: { review: { kind: 'hosted' } } } }
  ])('rejects unsupported official manifests before linking at either boundary: %j', async (change) => {
    const { build, out, independentArchive } = fixture()
    const file = join(build, 'plugin.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    Object.assign(manifest.extensions['com.cherryai.studio'], change)
    writeFileSync(file, JSON.stringify(manifest))
    await expect(packageDirectory(build, out)).rejects.toThrow(/extension at/)
    expect(() => verifyPackage(independentArchive())).toThrow(/extension at/)
    expect(existsSync(out)).toBe(false)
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
      inventory: ['com.cherryai.studio/server/index.mjs', 'plugin.json'].map((path) => {
        const bytes = readFileSync(join(build, path))
        return { path, length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
      })
    })
    expect(() => verifyPackage(packed.path, '0'.repeat(64))).toThrow('integrity mismatch')
    writeFileSync(join(root, 'server', 'index.mjs'), 'export default 0')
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
    writeFileSync(join(other, 'com.cherryai.studio/server/index.mjs'), 'export default 1')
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
    symlinkSync(join(root, 'server'), ui, 'junction')
    await expect(packageDirectory(build, out)).rejects.toThrow('regular file')
    expect(existsSync(out)).toBe(false)
  })
})
