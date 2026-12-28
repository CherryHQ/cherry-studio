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

import { packFixture } from '../../src/main/features/plugins/__tests__/npmFixture'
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
  const manifest = JSON.parse(generateSchemas().get('examples/github.json')!)
  manifest.extensions['com.cherryai.studio'].native.ui = './com.cherryai.studio/ui/index.mjs'
  writeFileSync(join(build, 'plugin.json'), JSON.stringify(manifest))
  for (const part of ['server', 'ui'])
    writeFileSync(join(root, part, 'index.mjs'), 'throw new Error("unexpected module execution"); export default {}')
  function independentArchive() {
    const files = ['plugin.json', 'com.cherryai.studio/server/index.mjs', 'com.cherryai.studio/ui/index.mjs']
    if (existsSync(join(root, 'ui/styles.css'))) files.push('com.cherryai.studio/ui/styles.css')
    const archive = packFixture(new Map(files.map((name) => [name, readFileSync(join(build, name))])))
    const path = join(dir, 'independent.tgz')
    writeFileSync(path, archive.bytes)
    return path
  }
  return { build, out, root, independentArchive }
}

describe('package directory', () => {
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

  it.each([
    ['import fs from "node:fs"; export default fs', 'Unexpected external import'],
    ['export default import("./lazy.mjs")', 'Unexpected dynamic import'],
    ['await (Promise.resolve()); export default {}', 'Unsupported top-level await'],
    ['const x = 1; export {x}', 'Missing default plugin export']
  ])('rejects incompatible UI modules at both package boundaries (%s)', async (source, reason) => {
    const { build, out, root, independentArchive } = fixture()
    writeFileSync(join(root, 'ui/index.mjs'), source)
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

  const scope = '@scope ([data-cherry-plugin="cherry.github"])'
  it.each([
    `${scope} { @property --app-user-font-family { syntax: "*"; inherits: true; initial-value: serif; } }`,
    `${scope} { @media screen { @supports (display: grid) { @font-face { font-family: host } } } }`,
    `${scope} { @keyframes spin { to { opacity: 0 } } }`,
    `${scope} { @layer reset, base; }`,
    `${scope} { @media screen { @property --cherry_other__size { syntax: "*"; inherits: true } } }`,
    '@scope ([data-cherry-plugin="cherry.other"]) {\nbutton {}\n}',
    `${scope} {\n}\nbody { display: none }`,
    `${scope} {\nbutton {}\n}\n@media print { body {} }`,
    `${scope};`,
    `${scope} {\nbutton {}`
  ])('rejects an invalid stylesheet at both package boundaries: %s', async (css) => {
    const { build, out, root, independentArchive } = fixture()
    writeFileSync(join(root, 'ui/styles.css'), css)
    const path = independentArchive()
    expect.soft(() => verifyPackage(path)).toThrow('Expected scoped plugin CSS')
    await expect(packageDirectory(build, out)).rejects.toThrow('Expected scoped plugin CSS')
    expect(existsSync(out)).toBe(false)
  })

  it('keeps plugin-specific registrations and animation names inside a complete scope', async () => {
    const { build, out, root } = fixture()
    const css = `${scope} {
      @property --cherry_github__size { syntax: "*"; inherits: false }
      @keyframes cherry_github__pulse { to { opacity: 0.5 } }
      @layer cherry_github__utilities { button { animation: cherry_github__pulse 1s } }
    }`
    writeFileSync(join(root, 'ui/styles.css'), css)
    const packed = await packageDirectory(build, out)
    expect(verifyPackage(packed.path).inventory.map((item) => item.path)).toContain('com.cherryai.studio/ui/styles.css')
  })

  it('accepts a complete scope with nested rules, comments and literal braces', async () => {
    const { build, out, root } = fixture()
    const css = `${scope} {\n/* } */ @media print { button::after { content: "}" } }\n}\n`
    writeFileSync(join(root, 'ui/styles.css'), css)
    const { path, integrity } = await packageDirectory(build, out)
    expect(verifyPackage(path, integrity).inventory.map((file) => file.path)).toContain(
      'com.cherryai.studio/ui/styles.css'
    )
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
