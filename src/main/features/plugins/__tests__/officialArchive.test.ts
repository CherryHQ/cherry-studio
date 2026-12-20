import { createHash } from 'node:crypto'

import { unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'

import { inspectOfficialArchive, maxArchiveBytes, packOfficialArchive } from '../package/official/archive'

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
            'https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/schema-v1.0.0/extension.schema.json',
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
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

describe('official package payload', () => {
  it('round-trips original bytes, canonical inventory and identity independently of insertion order', () => {
    const first = packOfficialArchive(files)
    const second = packOfficialArchive(new Map([...files].reverse()))
    expect(Buffer.compare(first.bytes, second.bytes)).toBe(0)
    const read = inspectOfficialArchive(first.bytes, { sha256: hash(first.bytes) })
    expect(read.fileName).toBe('cherry.example-1.2.3.cherry')
    const extracted = unzipSync(first.bytes)
    expect(read.inventory).toEqual(
      [ui, prefix + 'locales/en-us.json', 'plugin.json'].sort().map((path) => {
        const bytes = files.get(path)!
        expect(Buffer.from(extracted[path])).toEqual(bytes)
        return { path, length: bytes.length, sha256: hash(bytes) }
      })
    )
    expect(read.inventory).toEqual(first.inventory)
    expect(() =>
      inspectOfficialArchive(first.bytes, { target: { sdk: '2.0.0', cherry: '2.1.0', contracts: new Map() } })
    ).toThrow('compatibility')
  })

  it('binds a trusted digest even when a replacement ZIP is internally consistent', () => {
    const first = packOfficialArchive(files)
    const replacement = packOfficialArchive(new Map(files).set(ui, Buffer.from('export default 1')))
    expect(() => inspectOfficialArchive(replacement.bytes, { sha256: first.sha256 })).toThrow('SHA-256 mismatch')
  })

  it('requires every declared module and excludes undeclared code and binary files', () => {
    const missing = new Map(files)
    missing.delete(ui)
    expect(() => packOfficialArchive(missing)).toThrow('Missing declared entry')
    expect(() => packOfficialArchive(new Map(files).set(prefix + 'server/index.mjs', source))).toThrow(
      'Undeclared entry'
    )
    expect(() => packOfficialArchive(new Map(files).set(ui, Buffer.from([0, 1])))).toThrow('Binary payload')
    for (const path of ['package.json', prefix + 'install.sh', prefix + 'bin/tool.exe', prefix + 'assets/CON.svg']) {
      expect(() => packOfficialArchive(new Map(files).set(path, source))).toThrow('Invalid package path')
    }
  })

  it('rejects traversal, collisions and compressed data before copying entries', () => {
    for (const path of [
      '../plugin.json',
      '/plugin.json',
      'C:/plugin.json',
      prefix + 'assets/../a.svg',
      prefix + 'assets/a\\b.svg',
      prefix + 'assets/é.svg'
    ]) {
      expect(() => inspectOfficialArchive(zipSync({ [path]: source }, { level: 0 }))).toThrow('Invalid package path')
    }
    const collision = zipSync({ [prefix + 'assets/A.svg']: source, [prefix + 'assets/a.svg']: source }, { level: 0 })
    expect(() => inspectOfficialArchive(collision)).toThrow('Duplicate package path')
    expect(() => inspectOfficialArchive(zipSync({ 'plugin.json': manifest }, { level: 6 }))).toThrow('stored ZIP')
    const oversized = Buffer.from(packOfficialArchive(files).bytes)
    const central = oversized.indexOf(Buffer.from('PK\x01\x02'))
    oversized.writeUInt32LE(maxArchiveBytes + 1, central + 20)
    oversized.writeUInt32LE(maxArchiveBytes + 1, central + 24)
    expect(() => inspectOfficialArchive(oversized)).toThrow('limit exceeded')
  })

  it('rejects link attributes, hidden data, local header discrepancies and stale CRCs', () => {
    const { bytes } = packOfficialArchive(files)
    const original = Buffer.from(bytes)
    const link = Buffer.from(bytes)
    link.writeUInt32LE((0o120777 << 16) >>> 0, original.indexOf(Buffer.from('PK\x01\x02')) + 38)
    const local = Buffer.from(bytes)
    local[30] ^= 1
    const corrupt = Buffer.from(bytes)
    corrupt[original.indexOf(source)] ^= 1
    for (const changed of [link, local, corrupt, Buffer.concat([bytes, Buffer.from('extra')])]) {
      expect(() => inspectOfficialArchive(changed)).toThrow('Non-canonical archive')
    }
  })
})
