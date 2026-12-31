import { Ajv2020 } from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'

import { releaseVersion } from '@cherrystudio/agent-plugin-format/extension'
import { parseOfficialManifest } from '@cherrystudio/agent-plugin-format/manifest'

import { generateSchemas } from './schemas'

const files = generateSchemas()
const ajv = new Ajv2020({ strictRequired: false })
const load = (filename: string) => JSON.parse(files.get(filename)!)
const validateExtension = ajv.compile(load('extension.schema.json'))
const validatePlugin = ajv.compile(load('plugin.schema.json'))
const validateCatalog = ajv.compile(load('catalog.schema.json'))

describe('generated plugin schemas', () => {
  it.each(['model.generate', 'model.image.generate'])(
    'accepts the %s request independently in both package formats',
    (grant) => {
      const plugin = load('examples/github.json')
      const key = 'com.cherryai.studio'
      const extension = { ...plugin.extensions[key], hostAccess: [grant] }
      const root = { ...plugin, extensions: { [key]: extension } }
      expect(validatePlugin(root)).toBe(true)
      expect(parseOfficialManifest(JSON.stringify(root)).extension.hostAccess).toEqual([grant])
      const communityFiles = generateSchemas(true)
      const community = JSON.parse(communityFiles.get('examples/community.json')!)
      community.extensions[key].hostAccess = [grant]
      expect(
        new Ajv2020({ strictRequired: false }).validate(
          JSON.parse(communityFiles.get('community.schema.json')!),
          community
        )
      ).toBe(true)
    }
  )

  it('uses the same extension for an optional, explicitly requested Worker and its fallback', () => {
    const plugin = load('examples/github.json')
    const key = 'com.cherryai.studio'
    const server = plugin.extensions[key]
    const entry = { id: 'reviews', entry: './com.cherryai.studio/workers/summary.mjs' }
    const workers = { protocol: 1, summary: entry }
    const workersV2 = {
      protocol: 2,
      views: [{ id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' }]
    }
    const live = { ...server, hostAccess: [...server.hostAccess, 'ui.worker'], workers }
    const liveV2 = { ...server, hostAccess: [...server.hostAccess, 'ui.worker'], workers: workersV2 }
    for (const extension of [server, live, liveV2]) {
      const root = { ...plugin, extensions: { [key]: extension } }
      expect(validateExtension(extension)).toBe(true)
      expect(validatePlugin(root)).toBe(true)
      expect(parseOfficialManifest(JSON.stringify(root), { sdk: '1.0.0', cherry: '2.3.0' }).extension).toEqual(
        extension
      )
    }
    for (const extension of [
      { ...server, workers },
      { ...server, hostAccess: ['ui.worker'] },
      { ...live, workers: { protocol: 1, header: entry } },
      { ...live, workers: { protocol: 2, summary: entry } },
      { ...live, workers: { protocol: 2, views: [] } },
      { ...live, workers: { protocol: 1 } }
    ]) {
      const root = { ...plugin, extensions: { [key]: extension } }
      expect(validateExtension(extension)).toBe(false)
      expect(validatePlugin(root)).toBe(false)
      expect(() => parseOfficialManifest(JSON.stringify(root))).toThrow(/extension/)
    }
  })

  it('rejects entries the official installer cannot activate', () => {
    const plugin = load('examples/github.json')
    const key = 'com.cherryai.studio'
    const server = plugin.extensions[key]
    const ui = './com.cherryai.studio/ui/index.mjs'
    for (const change of [
      { native: { ui } },
      { native: { ...server.native, ui } },
      { contributes: { mcpServers: { review: { kind: 'hosted' } } } }
    ]) {
      const extension = { ...server, ...change }
      const root = { ...plugin, extensions: { [key]: extension } }
      expect(validateExtension(extension)).toBe(false)
      expect(validatePlugin(root)).toBe(false)
      expect(() => parseOfficialManifest(JSON.stringify(root))).toThrow(/extension/)
    }
  })

  it('reproduces both examples and validates them with the standalone, composed and offline contracts', () => {
    expect(generateSchemas()).toEqual(files)
    for (const file of ['examples/minimal.json', 'examples/github.json']) {
      const plugin = load(file)
      expect(validatePlugin(plugin)).toBe(true)
      expect(validateExtension(plugin.extensions['com.cherryai.studio'])).toBe(true)
      const parsed = parseOfficialManifest(files.get(file)!)
      expect(parsed.pluginId).toBe(plugin.name)
      expect(parsed.extension.native).toEqual({ server: './com.cherryai.studio/server/index.mjs' })
    }
  })

  it('rejects the same non-canonical release versions in the editor schema, the contract and the CLI', () => {
    const plugin = load('examples/minimal.json')
    // A release version is canonical only when semver.valid(version) === version, so the editor must
    // not accept leading zeros, empty prerelease identifiers, build metadata or a v prefix.
    const canonical = ['1.0.0', '0.0.0', '1.0.0-rc.1', '1.0.0-alpha', '1.0.0-0.3.7', '1.0.0-0a', '1.0.0--1']
    const nonCanonical = [
      '01.0.0',
      '1.0.0-rc..1',
      '1.0.0-01',
      '1.0.0-',
      '1.0',
      '1.0.0+b.1',
      'v1.0.0',
      '9007199254740992.0.0'
    ]
    for (const version of canonical) {
      const manifest = JSON.stringify({ ...plugin, version })
      expect(validatePlugin({ ...plugin, version })).toBe(true)
      expect(releaseVersion.safeParse(version).success).toBe(true)
      expect(() => parseOfficialManifest(manifest)).not.toThrow()
    }
    for (const version of nonCanonical) {
      const manifest = JSON.stringify({ ...plugin, version })
      expect(validatePlugin({ ...plugin, version })).toBe(false)
      expect(releaseVersion.safeParse(version).success).toBe(false)
      expect(() => parseOfficialManifest(manifest)).toThrow()
    }
  })

  it.each(['^one.0.0', '>=', '1.2.3.4'])('rejects the malformed engine operand %s in generated schemas', (range) => {
    const plugin = load('examples/minimal.json')
    const extension = plugin.extensions['com.cherryai.studio']
    for (const field of ['sdk', 'cherry']) {
      const modified = { ...extension, engines: { ...extension.engines, [field]: range } }
      expect(validateExtension(modified)).toBe(false)
      const manifest = { ...plugin, extensions: { 'com.cherryai.studio': modified } }
      expect(validatePlugin(manifest)).toBe(false)
      expect(() => parseOfficialManifest(JSON.stringify(manifest))).toThrow('Invalid version range')
    }
  })

  it.each([
    '^1.0.0 || ^2.0.0',
    '>=2.3.0 <3',
    '1.2 - 2.3',
    '~ > 1',
    '*>=1.2.3',
    '^ = 1',
    'v1.2.3',
    '^1.2.3-beta.1+build.2',
    '*',
    '||',
    '9007199254740991.0.0'
  ])('preserves the valid engine range %s in generated schemas and the CLI', (range) => {
    const plugin = load('examples/minimal.json')
    const extension = plugin.extensions['com.cherryai.studio']
    const modified = { ...extension, engines: { sdk: range, cherry: range } }
    expect(validateExtension(modified)).toBe(true)
    const manifest = { ...plugin, extensions: { 'com.cherryai.studio': modified } }
    expect(validatePlugin(manifest)).toBe(true)
    expect(() => parseOfficialManifest(JSON.stringify(manifest))).not.toThrow()
  })

  it('declares the dialect only at the resource root while retaining the manifest property', () => {
    const plugin = load('plugin.schema.json')
    expect(plugin.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    const embedded = plugin.allOf[1].properties.extensions.properties['com.cherryai.studio']
    const key = 'com.cherryai.studio'
    const example = load('examples/minimal.json')
    for (const tag of ['schema-v1.0.0', 'schema-v1.0.1', 'schema-v1.1.0', 'schema-v1.2.0', 'schema-v2.0.0']) {
      const $schema = load('extension.schema.json').$id.replace(/schema-v[0-9.]+/, tag)
      const extension = { ...example.extensions[key], $schema }
      expect(validateExtension(extension)).toBe(tag.startsWith('schema-v1.'))
      expect(validatePlugin({ ...example, extensions: { [key]: extension } })).toBe(tag.startsWith('schema-v1.'))
    }
    expect([plugin.allOf[0].$schema, embedded.$schema]).toEqual([undefined, undefined])
  })

  it('applies upstream, official and nested constraints to the same document', () => {
    const plugin = load('examples/github.json')
    const key = 'com.cherryai.studio'
    const extension = plugin.extensions[key]
    for (const invalid of [
      { ...plugin, name: 'builtin.sample' },
      { ...plugin, name: 'cherry.sample--typo' },
      { ...plugin, extensions: {} },
      { ...plugin, extensions: { [key]: { ...extension, contracts: { 'vcs.git': '^1.0.0' } } } },
      { ...plugin, extensions: { ...plugin.extensions, 'invalid/key': {} } },
      { ...plugin, extensions: { [key]: { ...extension, $schema: 'https://example.org/unknown' } } },
      { ...plugin, extensions: { [key]: { ...extension, hostAccess: ['grant.all'] } } }
    ]) {
      expect(validatePlugin(invalid)).toBe(false)
      expect(() => parseOfficialManifest(JSON.stringify(invalid))).toThrow()
    }
  })

  it('requires release integrity, update floors and revocation metadata in the catalog payload', () => {
    const release = {
      pluginId: 'cherry.sample',
      version: '1.0.0',
      channel: 'stable',
      sourceSha: 'c'.repeat(40),
      platform: 'universal',
      engines: { sdk: '^1', cherry: '^2' },
      capabilityDigest: 'd'.repeat(64),
      assetUrl: 'https://registry.npmjs.org/@cherrystudio/official-sample/-/official-sample-1.0.0.tgz',
      integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
      tarballLength: 900
    }
    const catalog = {
      sequence: 1,
      expiresAt: 1900000000,
      releases: [release],
      minimumSafeVersions: { 'cherry.sample': '1.0.0' },
      revocations: [{ pluginId: 'cherry.sample', integrity: release.integrity }]
    }
    expect(validateCatalog(catalog)).toBe(true)
    for (const range of ['^one.0.0', '>=']) {
      for (const field of ['sdk', 'cherry']) {
        const invalidRelease = { ...release, engines: { ...release.engines, [field]: range } }
        expect(validateCatalog({ ...catalog, releases: [invalidRelease] })).toBe(false)
      }
    }
    for (const range of ['^1.0.0 || ^2.0.0', '>=2.3.0 <3']) {
      const validRelease = { ...release, engines: { sdk: range, cherry: range } }
      expect(validateCatalog({ ...catalog, releases: [validRelease] })).toBe(true)
    }
    for (const change of [
      { integrity: 'invalid' },
      { tarballLength: 0 },
      { assetUrl: 'https://example.org/pkg.tgz' },
      { pluginId: 'builtin.sample' }
    ]) {
      expect(validateCatalog({ ...catalog, releases: [{ ...release, ...change }] })).toBe(false)
    }
    for (const field of ['sequence', 'expiresAt', 'minimumSafeVersions', 'revocations']) {
      expect(validateCatalog({ ...catalog, [field]: undefined })).toBe(false)
    }
  })
})
