import { gunzipSync, gzipSync } from 'node:zlib'

import { Header } from 'tar'
import { describe, expect, it } from 'vitest'

import { maxArchiveBytes, readOfficialArchive, readCommunityArchive } from '@cherrystudio/agent-plugin-format/archive'

import { capabilityDigest } from '../package/official/trust'
import { npmFixture, packFixture } from './npmFixture'

const prefix = 'com.cherryai.studio/'
const server = prefix + 'server/index.mjs'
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
          native: { server: './' + server }
        }
      }
    },
    null,
    2
  )
)
const files = new Map([
  [server, source],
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
    missing.delete(server)
    expect(() => packFixture(missing)).toThrow('Missing declared entry')
    expect(() => packFixture(new Map(files).set(ui, source))).toThrow('Invalid package path')
    expect(() => packFixture(new Map(files).set(server, Buffer.from([0, 1])))).toThrow('Binary payload')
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

describe('official Worker package', () => {
  const worker = prefix + 'workers/summary.mjs'
  const entry = { id: 'list', entry: './' + worker }
  const extension = {
    $schema:
      'https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/refs/tags/schema-v1.0.0/extension.schema.json',
    engines: { sdk: '^1.0.0', cherry: '^2' },
    hostAccess: ['ui.worker'],
    native: { server: './' + server },
    workers: { protocol: 1, summary: entry }
  }
  function archive(change: Record<string, unknown> = {}, name = 'cherry.example') {
    const root = {
      ...JSON.parse(manifest.toString()),
      name,
      extensions: { 'com.cherryai.studio': { ...extension, ...change } }
    }
    return new Map([
      ['plugin.json', Buffer.from(JSON.stringify(root))],
      [server, source],
      [worker, source]
    ])
  }

  it('preserves the signed v1 access digest regardless of Worker declaration order', () => {
    const path = prefix + 'workers/header.mjs'
    const header = { id: 'status', entry: './' + path }
    for (const workers of [
      { header, summary: entry, protocol: 1 },
      { protocol: 1, summary: entry, header }
    ]) {
      const pkg = readOfficialArchive(npmFixture(archive({ workers }).set(path, source)))
      expect(pkg.files[path]).toEqual(source)
      expect(capabilityDigest(pkg)).toBe('9ae7ef89948e8a1330d9b8ab88746d3566a870356ced1f4006df539872f075b8')
    }
  })

  it('binds an optional Worker to its declared slot on the same SDK as static packages', () => {
    const bytes = npmFixture(archive())
    const pkg = readOfficialArchive(bytes, { target: { sdk: '1.0.0', cherry: '2.1.0' } })
    expect(pkg.files[worker]).toEqual(source)
    expect(() => readOfficialArchive(bytes, { target: { sdk: '2.0.0', cherry: '2.1.0' } })).toThrow(/compatibility/)
    const renamed = readOfficialArchive(
      npmFixture(archive({ workers: { protocol: 1, summary: { ...entry, id: 'other' } } }))
    )
    expect(capabilityDigest(renamed)).not.toBe(capabilityDigest(pkg))
    const community = npmFixture(archive({}, 'alice.example').set(server, Buffer.from('export default {}')), {
      name: '@alice/cherry-plugin-example',
      version: '1.2.3'
    })
    expect(readCommunityArchive(community).manifest.extension).toEqual(pkg.manifest.extension)
    for (const change of [
      { workers: undefined },
      { hostAccess: [] },
      { native: { ...extension.native, ui: './' + ui } },
      { workers: { protocol: 1 } },
      { workers: { protocol: 2, summary: entry } },
      { workers: { protocol: 1, header: entry } },
      { workers: { protocol: 1, summary: entry, badge: entry } },
      { workers: { protocol: 1, summary: { ...entry, entry: 'https://example.com/worker.mjs' } } },
      { $schema: extension.$schema.replace('schema-v1.0.0', 'schema-v2.0.0') }
    ])
      expect(() => readOfficialArchive(npmFixture(archive(change)))).toThrow(/extension|compatibility/)
  })

  it('rejects missing, undeclared or non-bundled modules before activation', () => {
    const missing = archive()
    missing.delete(worker)
    expect(() => readOfficialArchive(npmFixture(missing))).toThrow(/Worker/)
    expect(() => packFixture(new Map(files).set(worker, source))).toThrow(/Undeclared/)
    for (const text of [
      'import "./external.js"',
      'export * from "./external.js"',
      'await import("./external.js")',
      'importScripts("a")',
      'new Worker("nested")',
      'x'.repeat(512 * 1024 + 1)
    ])
      expect(() => readOfficialArchive(npmFixture(archive().set(worker, Buffer.from(text))))).toThrow(/Worker/)
  })

  it('validates workers.protocol = 2 named views with order-independent capability digests and fail-closed bounds', () => {
    const prPath = prefix + 'workers/pr-review-list.mjs'
    const settingsPath = prefix + 'workers/settings-panel.mjs'
    const prView = { id: 'pr-review-list', entry: './' + prPath }
    const settingsView = { id: 'settings-panel', entry: './' + settingsPath }
    function archiveV2(
      views: unknown,
      extraFiles: Record<string, Buffer> = { [prPath]: source, [settingsPath]: source },
      name = 'cherry.example'
    ) {
      const root = {
        ...JSON.parse(manifest.toString()),
        name,
        extensions: {
          'com.cherryai.studio': {
            ...extension,
            workers: { protocol: 2, views }
          }
        }
      }
      return new Map<string, Buffer>([
        ['plugin.json', Buffer.from(JSON.stringify(root))],
        [server, source],
        ...Object.entries(extraFiles)
      ])
    }

    const forward = readOfficialArchive(npmFixture(archiveV2([prView, settingsView])))
    const reversed = readOfficialArchive(npmFixture(archiveV2([settingsView, prView])))
    expect(forward.files[prPath]).toEqual(source)
    expect(forward.files[settingsPath]).toEqual(source)
    expect(capabilityDigest(forward)).toBe(capabilityDigest(reversed))
    const single = readOfficialArchive(npmFixture(archiveV2([prView], { [prPath]: source })))
    expect(capabilityDigest(single)).not.toBe(capabilityDigest(forward))

    // Up to 8 named views are allowed; 9 views or 0 views are rejected.
    const eightViews = Array.from({ length: 8 }, (_, index) => ({
      id: `view-${index}`,
      entry: `./${prefix}workers/view-${index}.mjs`
    }))
    const eightFiles = Object.fromEntries(eightViews.map((view) => [view.entry.slice(2), source]))
    expect(readOfficialArchive(npmFixture(archiveV2(eightViews, eightFiles))).manifest.pluginId).toBe('cherry.example')

    const nineViews = [...eightViews, { id: 'view-8', entry: `./${prefix}workers/view-8.mjs` }]
    const nineFiles = { ...eightFiles, [`${prefix}workers/view-8.mjs`]: source }
    expect(() => readOfficialArchive(npmFixture(archiveV2(nineViews, nineFiles)))).toThrow(/extension/)
    expect(() => readOfficialArchive(npmFixture(archiveV2([], {})))).toThrow(/extension/)

    // Duplicate (including case-insensitive), mismatched entry, missing, oversized, non-bundled, and undeclared fail closed.
    expect(() =>
      readOfficialArchive(
        npmFixture(
          archiveV2([prView, { id: 'PR-REVIEW-LIST', entry: `./${prefix}workers/PR-REVIEW-LIST.mjs` }], {
            [prPath]: source
          })
        )
      )
    ).toThrow(/Duplicate Worker view/)
    expect(() =>
      readOfficialArchive(
        npmFixture(archiveV2([{ id: 'pr-review-list', entry: './' + settingsPath }], { [settingsPath]: source }))
      )
    ).toThrow(/Expected/)
    expect(() => readOfficialArchive(npmFixture(archiveV2([prView], {})))).toThrow(/Missing or oversized Worker/)
    expect(() =>
      readOfficialArchive(npmFixture(archiveV2([prView], { [prPath]: Buffer.from('x'.repeat(512 * 1024 + 1)) })))
    ).toThrow(/Missing or oversized Worker/)
    expect(() =>
      readOfficialArchive(npmFixture(archiveV2([prView], { [prPath]: Buffer.from('import "./dep.js"') })))
    ).toThrow(/Worker/)
    expect(() =>
      readOfficialArchive(npmFixture(archiveV2([prView], { [prPath]: source, [settingsPath]: source })))
    ).toThrow(/Undeclared entry/)

    // A community package using protocol = 2 cannot pass official archive verification.
    const communityBytes = npmFixture(
      archiveV2([prView], { [prPath]: source }, 'alice.example').set(server, Buffer.from('export default {}')),
      { name: '@alice/cherry-plugin-example', version: '1.2.3' }
    )
    expect(() => readOfficialArchive(communityBytes)).toThrow()
    expect(readCommunityArchive(communityBytes).manifest.pluginId).toBe('alice.example')
  })
})
