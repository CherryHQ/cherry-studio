import { posix } from 'node:path'

import { Ajv2020 } from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'

import { releaseVersion } from '../../src/main/features/plugins/package/official/contracts'
import {
  parseCommunityManifest,
  parseOfficialManifest
} from '../../src/main/features/plugins/package/official/manifest'
import { generateSchemas, generateWorkerSchema } from './schemas'

const files = generateSchemas()
const ajv = new Ajv2020({ strictRequired: false })
const load = (filename: string) => JSON.parse(files.get(filename)!)
const validateExtension = ajv.compile(load('extension.schema.json'))
const validatePlugin = ajv.compile(load('plugin.schema.json'))
const validateCatalog = ajv.compile(load('catalog.schema.json'))

describe('generated plugin schemas', () => {
  it('keeps the reviewed Worker entry out of the published 1.0 extension contract', () => {
    const schema = JSON.parse(generateWorkerSchema())
    const validate = ajv.compile(schema)
    const entry = { id: 'reviews', entry: './com.cherryai.studio/workers/summary.mjs' }
    const extension = {
      ...load('examples/github.json').extensions['com.cherryai.studio'],
      $schema: schema.$id,
      engines: { sdk: '^1.1.0', cherry: '^2' },
      hostAccess: ['ui.worker'],
      workers: { protocol: 1, summary: entry }
    }
    expect(validate(extension)).toBe(true)
    expect(validateExtension(extension)).toBe(false)
    expect(validate({ ...extension, hostAccess: [] })).toBe(false)
    expect(validate({ ...extension, workers: { protocol: 1, header: entry } })).toBe(false)
  })

  it('preserves official-only Worker validation with composed root declarations', () => {
    const manifest = load('examples/github.json')
    const worker = JSON.parse(generateWorkerSchema())
    const extension = {
      ...manifest.extensions['com.cherryai.studio'],
      $schema: worker.$id,
      engines: { sdk: '^1.1.0', cherry: '^2' },
      hostAccess: ['ui.worker'],
      workers: { protocol: 1, summary: { id: 'reviews', entry: './com.cherryai.studio/workers/summary.mjs' } }
    }
    for (const $schema of [manifest.$schema, load('plugin.schema.json').$id]) {
      const declared = { ...manifest, $schema, extensions: { 'com.cherryai.studio': extension } }
      expect(parseOfficialManifest(JSON.stringify(declared)).extension).toEqual(extension)
      const invalid = {
        ...declared,
        extensions: { 'com.cherryai.studio': { ...extension, engines: { sdk: '^1', cherry: '^2' } } }
      }
      expect(() => parseOfficialManifest(JSON.stringify(invalid))).toThrow(
        expect.objectContaining({ stage: 'compatibility', pointer: '/extensions/com.cherryai.studio/engines/sdk' })
      )
    }
    const community = JSON.parse(generateSchemas(true).get('examples/community.json')!)
    community.extensions['com.cherryai.studio'] = extension
    expect(() => parseCommunityManifest(JSON.stringify(community))).toThrow(
      expect.objectContaining({ stage: 'extension' })
    )
  })

  it('reproduces both examples and validates them with the standalone, composed and offline contracts', () => {
    expect(generateSchemas()).toEqual(files)
    for (const file of ['examples/minimal.json', 'examples/github.json']) {
      const plugin = load(file)
      expect(validatePlugin(plugin)).toBe(true)
      expect(validateExtension(plugin.extensions['com.cherryai.studio'])).toBe(true)
      expect(parseOfficialManifest(files.get(file)!).pluginId).toBe(plugin.name)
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

  it.each(['^one.0.0', '>='])('rejects the malformed engine operand %s in generated schemas', (range) => {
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

  it.each(['examples/minimal.json', 'examples/github.json'])(
    'resolves %s directly to a local schema that validates Cherry fields',
    (file) => {
      const manifest = load(file)
      const schemaFile = posix.join(posix.dirname(file), manifest.$schema)
      expect(files.has(schemaFile)).toBe(true)
      const check = new Ajv2020({ strictRequired: false }).compile(load(schemaFile))
      expect(check(manifest)).toBe(true)
      expect(() => parseOfficialManifest(JSON.stringify(manifest))).not.toThrow()
      manifest.extensions['com.cherryai.studio'].engines.sdk = 123
      expect(check(manifest)).toBe(false)
      expect(() => parseOfficialManifest(JSON.stringify(manifest))).toThrow()
    }
  )

  it('accepts the composed identifier while retaining upstream declarations and rejecting unknown ones', () => {
    const manifest = load('examples/minimal.json')
    for (const $schema of [
      load('plugin.schema.json').$id,
      'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json'
    ]) {
      const declared = { ...manifest, $schema }
      expect(validatePlugin(declared)).toBe(true)
      expect(() => parseOfficialManifest(JSON.stringify(declared))).not.toThrow()
    }
    for (const $schema of [
      'https://example.org/plugin.schema.json',
      '../extension.schema.json',
      '../community.schema.json',
      load('plugin.schema.json').$id.replace('plugin.schema.json', 'community.schema.json')
    ]) {
      const declared = { ...manifest, $schema }
      expect(validatePlugin(declared)).toBe(false)
      expect(() => parseOfficialManifest(JSON.stringify(declared))).toThrow()
    }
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
      { ...plugin, extensions: { [key]: { ...extension, hostAccess: ['grant.all'] } } },
      {
        ...plugin,
        extensions: {
          [key]: {
            ...extension,
            native: { ui: './com.cherryai.studio/ui/index.mjs' },
            contributes: { mcpServers: { review: { kind: 'hosted' } } }
          }
        }
      }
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
