import { gunzipSync, gzipSync } from 'node:zlib'

import { Header } from 'tar'
import { describe, expect, it } from 'vitest'

import { maxArchiveBytes, readOfficialArchive } from '../package/official/archive'
import { npmFixture, packFixture } from './npmFixture'

const prefix = 'com.cherryai.studio/'
const ui = prefix + 'ui/index.mjs'
const source = Buffer.from('throw new Error("must not run")')
const manifest = Buffer.from(
  JSON.stringify(
    {
      $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
      name: 'cherry.example',
      version: '1.2.3',
      extensions: {
        'com.cherryai.studio': {
          $schema:
            'https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/refs/tags/schema-v1.0.0/extension.schema.json',
          engines: { sdk: '^1', cherry: '^2' },
          hostAccess: [],
          native: { ui: './' + ui }
        }
      }
    },
    null,
    2
  )
)
const files = new Map([
  [ui, source],
  ['plugin.json', manifest],
  [prefix + 'locales/en-us.json', Buffer.from('{}')]
])

describe('official npm package', () => {
  const metadata = { name: '@cherrystudio/official-example', version: '1.2.3' }

  it('accepts additional npm metadata and exposes the original plugin files', () => {
    const bytes = npmFixture(files, { ...metadata, license: 'MIT' })
    const read = readOfficialArchive(bytes)
    expect(read.manifest).toMatchObject({ pluginId: 'cherry.example', version: '1.2.3' })
    expect(read.files).toEqual(Object.fromEntries(files))
    expect(() => readOfficialArchive(bytes, { target: { sdk: '2.0.0', cherry: '2.1.0' } })).toThrow('compatibility')
  })

  it('rejects wrong npm identities, duplicate entries and undeclared files', () => {
    for (const change of [{ name: '@cherrystudio/official-other' }, { version: '2.0.0' }]) {
      expect(() => readOfficialArchive(npmFixture(files, { ...metadata, ...change }))).toThrow('npm package identity')
    }
    expect(() => readOfficialArchive(npmFixture(files, metadata, ['plugin.json']))).toThrow('Duplicate package path')
    expect(() => readOfficialArchive(npmFixture(files, metadata, ['package.json']))).toThrow('Unexpected npm metadata')
    for (const path of ['index.js', prefix + 'install.sh', prefix + 'bin/tool.exe', prefix + 'assets/CON.svg']) {
      expect(() => packFixture(new Map(files).set(path, source))).toThrow('Invalid package path')
    }
  })

  it('requires declared modules and rejects undeclared code and binary files', () => {
    const missing = new Map(files)
    missing.delete(ui)
    expect(() => packFixture(missing)).toThrow('Missing declared entry')
    expect(() => packFixture(new Map(files).set(prefix + 'server/index.mjs', source))).toThrow('Undeclared entry')
    expect(() => packFixture(new Map(files).set(ui, Buffer.from([0, 1])))).toThrow('Binary payload')
  })

  it('rejects unsafe paths and unsupported records in the encoded tarball', () => {
    const tar = gunzipSync(npmFixture(files))
    function prepend(path: string, type: 'File' | 'SparseFile' = 'File') {
      const entry = Buffer.alloc(1024)
      new Header({ path: 'package/' + path, size: 1, type }).encode(entry)
      entry[512] = 65
      return gzipSync(Buffer.concat([entry, tar]))
    }
    for (const path of [
      '../plugin.json',
      '/plugin.json',
      'C:/plugin.json',
      prefix + 'assets/../a.svg',
      prefix + 'assets/é.svg'
    ]) {
      expect(() => readOfficialArchive(prepend(path))).toThrow('Invalid package path')
    }
    expect(() => readOfficialArchive(prepend(prefix + 'locales/EN-US.json'))).toThrow('Duplicate package path')
    expect(() => readOfficialArchive(prepend(ui, 'SparseFile'))).toThrow('Unexpected npm entry')
  })

  it('bounds decompression before parsing the tarball', () => {
    const oversized = gzipSync(Buffer.alloc(maxArchiveBytes * 1.5, 65))
    expect(() => readOfficialArchive(oversized)).toThrow(expect.objectContaining({ code: 'ERR_BUFFER_TOO_LARGE' }))
  })
})
