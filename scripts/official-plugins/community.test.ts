import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Ajv2020 } from 'ajv/dist/2020'
import { expect, it, onTestFinished } from 'vitest'

import { readCommunityArchive, readOfficialArchive } from '@cherrystudio/agent-plugin-format/archive'
import { inspectCommunityPackage } from '@cherrystudio/agent-plugin-format/community'
import { parseCommunityManifest, parseOfficialManifest } from '@cherrystudio/agent-plugin-format/manifest'

import { npmFixture } from '../../src/main/features/plugins/__tests__/npmFixture'
import { packageDirectory } from './package'
import { generateSchemas } from './schemas'

function example(name: string, community = true) {
  const base = JSON.parse(
    generateSchemas(community).get(community ? 'examples/community.json' : 'examples/minimal.json')!
  )
  return JSON.stringify({ ...base, name })
}

async function fixture(name: string, channel: 'community' | 'official') {
  const root = mkdtempSync(join(tmpdir(), 'community-plugin-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const build = join(root, 'build')
  const entry = join(build, 'com.cherryai.studio', 'server')
  mkdirSync(entry, { recursive: true })
  writeFileSync(join(entry, 'index.mjs'), 'throw new Error("inspection executed a plugin"); export default {}')
  writeFileSync(join(build, 'plugin.json'), example(name, channel === 'community'))
  if (channel === 'community') {
    mkdirSync(join(build, 'com.cherryai.studio/apps'))
    writeFileSync(join(build, 'com.cherryai.studio/apps/index.html'), '<main />')
  }
  const packed = await packageDirectory(build, join(root, 'out'), channel)
  return { bytes: readFileSync(packed.path), integrity: packed.integrity }
}

it('round-trips a community npm tarball without granting official identity or running its UI', async () => {
  const { bytes, integrity } = await fixture('alice.notes', 'community')
  const data = readCommunityArchive(bytes, { integrity })
  expect(data.metadata).toEqual({ name: '@alice/cherry-plugin-notes', version: '1.0.0' })
  expect(data.manifest.pluginId).toBe('alice.notes')
  expect(data.files['com.cherryai.studio/apps/index.html'].toString()).toBe('<main />')
  expect(() => readOfficialArchive(bytes, { integrity })).toThrow()
  expect(() => readCommunityArchive(bytes, { integrity: integrity + 'x' })).toThrow('integrity')
  expect(() => readCommunityArchive(bytes, { target: { sdk: '1.0.0', cherry: '1.0.0' } })).toThrow('Incompatible')
  const official = await fixture('cherry.notes', 'official')
  expect(() => readCommunityArchive(official.bytes)).toThrow()
})

it('records only statically verified entries and access in a community review', () => {
  const manifest = JSON.parse(example('alice.notes'))
  const extension = manifest.extensions['com.cherryai.studio']
  const worker = 'com.cherryai.studio/workers/summary.mjs'
  extension.hostAccess = ['ui.worker', 'agent.list']
  extension.workers = { protocol: 1, summary: { id: 'notes', entry: './' + worker } }
  const source = Buffer.from('throw new Error("inspection executed a plugin")')
  const files = new Map([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))],
    ['com.cherryai.studio/server/index.mjs', Buffer.from('throw new Error("executed"); export default {}')],
    ['com.cherryai.studio/apps/index.html', Buffer.from('<script>throw Error()</script>')],
    [worker, source]
  ])
  const metadata = { name: '@alice/cherry-plugin-notes', version: '1.0.0' }
  const bytes = npmFixture(files, metadata)
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  const pin = inspectCommunityPackage(bytes, integrity)
  expect(pin).toMatchObject({
    format: 2,
    entries: ['server', 'worker:summary', 'page'],
    hostAccess: ['agent.list', 'ui.worker']
  })
  expect(pin).not.toHaveProperty('hostedServers')
  expect(() =>
    readCommunityArchive(npmFixture(new Map(files).set('com.cherryai.studio/apps/notes.html', source), metadata))
  ).toThrow('Invalid package path')
  files.delete(worker)
  expect(() => readCommunityArchive(npmFixture(files, metadata))).toThrow('Missing or oversized Worker')

  // protocol = 2 requires engines.sdk >= 1.2.0 and records sorted named worker views in the community review pin.
  const v2Manifest = JSON.parse(example('alice.notes'))
  const v2Ext = v2Manifest.extensions['com.cherryai.studio']
  const betaPath = 'com.cherryai.studio/workers/beta-view.mjs'
  const alphaPath = 'com.cherryai.studio/workers/alpha-view.mjs'
  v2Ext.hostAccess = ['ui.worker']
  v2Ext.workers = {
    protocol: 2,
    views: [
      { id: 'beta-view', entry: './' + betaPath },
      { id: 'alpha-view', entry: './' + alphaPath }
    ]
  }
  const makeV2Bytes = () =>
    npmFixture(
      new Map([
        ['plugin.json', Buffer.from(JSON.stringify(v2Manifest))],
        ['com.cherryai.studio/server/index.mjs', Buffer.from('export default {}')],
        [betaPath, source],
        [alphaPath, source]
      ]),
      metadata
    )
  const oldSdkBytes = makeV2Bytes()
  const oldSdkIntegrity = 'sha512-' + createHash('sha512').update(oldSdkBytes).digest('base64')
  expect(() => inspectCommunityPackage(oldSdkBytes, oldSdkIntegrity)).toThrow(/1\.2\.0.*workers\.protocol = 2/)

  v2Ext.engines.sdk = '^1.2.0'
  const v2Bytes = makeV2Bytes()
  const v2Integrity = 'sha512-' + createHash('sha512').update(v2Bytes).digest('base64')
  expect(inspectCommunityPackage(v2Bytes, v2Integrity).entries).toEqual([
    'server',
    'worker:alpha-view',
    'worker:beta-view'
  ])
})

it('uses the Server and Worker contract in both the community editor and the reader', () => {
  const schema = JSON.parse(generateSchemas(true).get('community.schema.json')!)
  const check = new Ajv2020({ strictRequired: false }).compile(schema)
  const manifest = JSON.parse(example('alice.notes'))
  const extension = manifest.extensions['com.cherryai.studio']
  extension.hostAccess = ['ui.worker']
  extension.workers = { protocol: 1, summary: { id: 'notes', entry: './com.cherryai.studio/workers/summary.mjs' } }
  expect(check(manifest)).toBe(true)
  expect(parseCommunityManifest(JSON.stringify(manifest)).extension).toMatchObject(extension)
  for (const change of [
    { hostAccess: [] },
    { workers: undefined },
    { native: { ...extension.native, ui: './com.cherryai.studio/ui/index.mjs' } },
    { contributes: { mcpServers: { review: { kind: 'hosted' } } } }
  ]) {
    const json = JSON.stringify({ ...manifest, extensions: { 'com.cherryai.studio': { ...extension, ...change } } })
    expect(check(JSON.parse(json))).toBe(false)
    expect(() => parseCommunityManifest(json)).toThrow('extension')
  }
})

it('keeps the official and built-in namespaces out of author packages', () => {
  expect(() => parseOfficialManifest(example('alice.notes', false))).toThrow()
  for (const id of ['cherry.notes', 'cherrystudio.notes', 'builtin.vcs.git', 'notes', 'alice..notes']) {
    expect(() => parseCommunityManifest(example(id))).toThrow()
  }
  expect(parseCommunityManifest(example('alice.git.notes')).pluginId).toBe('alice.git.notes')
})

it('does not borrow an unrelated npm scope for the same manifest', () => {
  const bytes = npmFixture(
    new Map([
      ['plugin.json', Buffer.from(example('alice.notes'))],
      ['com.cherryai.studio/server/index.mjs', Buffer.from('export default {}')]
    ]),
    { name: '@bob/cherry-plugin-notes', version: '1.0.0' }
  )
  expect(() => readCommunityArchive(bytes)).toThrow('npm package identity')
})

it('generates a separate community editor schema without changing published official artifacts', () => {
  const files = generateSchemas(true)
  const check = new Ajv2020({ strictRequired: false }).compile(JSON.parse(files.get('community.schema.json')!))
  const manifest = JSON.parse(files.get('examples/community.json')!)
  expect(check(manifest)).toBe(true)
  manifest.extensions['com.cherryai.studio'].engines.sdk = '>='
  expect(check(manifest)).toBe(false)
  expect(() => parseCommunityManifest(JSON.stringify(manifest))).toThrow('Invalid version range')
  expect(check(JSON.parse(example('cherry.notes')))).toBe(false)
  expect(generateSchemas().has('community.schema.json')).toBe(false)
})

it('rejects community packages whose engines.sdk is below the minimum SDK for requested hostAccess', () => {
  const digest = (bytes: Uint8Array) => 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  const manifest = JSON.parse(example('alice.notes'))
  manifest.extensions['com.cherryai.studio'].hostAccess = ['model.generate']
  manifest.extensions['com.cherryai.studio'].engines.sdk = '^1.0.0'
  const underDeclared = npmFixture(
    new Map([
      ['plugin.json', Buffer.from(JSON.stringify(manifest))],
      ['com.cherryai.studio/server/index.mjs', Buffer.from('export default {}')]
    ]),
    { name: '@alice/cherry-plugin-notes', version: '1.0.0' }
  )
  expect(() => inspectCommunityPackage(underDeclared, digest(underDeclared))).toThrow(
    /\/engines\/sdk.*1\.1\.0.*model\.generate/
  )

  manifest.extensions['com.cherryai.studio'].engines.sdk = '^1.1.0'
  const valid = npmFixture(
    new Map([
      ['plugin.json', Buffer.from(JSON.stringify(manifest))],
      ['com.cherryai.studio/server/index.mjs', Buffer.from('export default {}')]
    ]),
    { name: '@alice/cherry-plugin-notes', version: '1.0.0' }
  )
  expect(inspectCommunityPackage(valid, digest(valid)).engines.sdk).toBe('^1.1.0')
})
