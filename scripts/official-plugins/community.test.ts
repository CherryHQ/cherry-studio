import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'

import { Ajv2020 } from 'ajv/dist/2020'
import { expect, it, onTestFinished } from 'vitest'

import { npmFixture } from '../../src/main/features/plugins/__tests__/npmFixture'
import { readCommunityArchive, readOfficialArchive } from '../../src/main/features/plugins/package/official/archive'
import {
  parseCommunityManifest,
  parseOfficialManifest
} from '../../src/main/features/plugins/package/official/manifest'
import { packageDirectory } from './package'
import { generateSchemas } from './schemas'

function example(name: string, channel: 'community' | 'official' = 'community') {
  const files = generateSchemas(channel === 'community')
  const base = JSON.parse(files.get(channel === 'community' ? 'examples/community.json' : 'examples/minimal.json')!)
  return JSON.stringify({ ...base, name })
}

async function fixture(name: string, channel: 'community' | 'official') {
  const root = mkdtempSync(join(tmpdir(), 'community-plugin-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const build = join(root, 'build')
  const ui = join(build, 'com.cherryai.studio/ui')
  mkdirSync(ui, { recursive: true })
  writeFileSync(join(ui, 'index.mjs'), 'throw new Error("inspection executed a plugin"); export default {}')
  writeFileSync(join(build, 'plugin.json'), example(name, channel))
  const packed = await packageDirectory(build, join(root, 'out'), channel)
  return { bytes: readFileSync(packed.path), integrity: packed.integrity }
}

it('round-trips a community npm tarball without granting official identity or running its UI', async () => {
  const { bytes, integrity } = await fixture('alice.notes', 'community')
  const data = readCommunityArchive(bytes, { integrity })
  expect(data.metadata).toEqual({ name: '@alice/cherry-plugin-notes', version: '1.0.0' })
  expect(data.manifest.pluginId).toBe('alice.notes')
  expect(() => readOfficialArchive(bytes, { integrity })).toThrow()
  expect(() => readCommunityArchive(bytes, { integrity: integrity + 'x' })).toThrow('integrity')
  expect(() => readCommunityArchive(bytes, { target: { sdk: '1.0.0', cherry: '1.0.0' } })).toThrow('Incompatible')
  const official = await fixture('cherry.notes', 'official')
  expect(() => readCommunityArchive(official.bytes)).toThrow()
})

it('keeps the official and built-in namespaces out of author packages', () => {
  expect(() => parseOfficialManifest(example('alice.notes'))).toThrow()
  for (const id of ['cherry.notes', 'cherrystudio.notes', 'builtin.vcs.git', 'notes', 'alice..notes']) {
    expect(() => parseCommunityManifest(example(id))).toThrow()
  }
  expect(parseCommunityManifest(example('alice.git.notes')).pluginId).toBe('alice.git.notes')
})

it('does not borrow an unrelated npm scope for the same manifest', () => {
  const bytes = npmFixture(
    new Map([
      ['plugin.json', Buffer.from(example('alice.notes'))],
      ['com.cherryai.studio/ui/index.mjs', Buffer.from('export default {}')]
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

it('resolves the community example declaration to its local schema and keeps channel identity checks', () => {
  const files = generateSchemas(true)
  const source = files.get('examples/community.json')!
  const manifest = JSON.parse(source)
  const schemaFile = posix.join('examples', manifest.$schema)
  expect(files.has(schemaFile)).toBe(true)
  const schema = JSON.parse(files.get(schemaFile)!)
  const check = new Ajv2020({ strictRequired: false }).compile(schema)
  for (const $schema of [manifest.$schema, schema.$id, 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json']) {
    const declared = { ...manifest, $schema }
    expect(check(declared)).toBe(true)
    expect(parseCommunityManifest(JSON.stringify(declared)).pluginId).toBe('alice.notes')
    expect(() => parseOfficialManifest(JSON.stringify(declared))).toThrow()
  }
  for (const $schema of [
    schema.$id.replace('community.schema.json', 'plugin.schema.json'),
    '../plugin.schema.json',
    'https://example.org/plugin.schema.json'
  ]) {
    const declared = { ...manifest, $schema }
    expect(check(declared)).toBe(false)
    expect(() => parseCommunityManifest(JSON.stringify(declared))).toThrow(
      expect.objectContaining({ stage: 'root', pointer: '/$schema' })
    )
  }
  manifest.extensions['com.cherryai.studio'].engines.sdk = 123
  expect(check(manifest)).toBe(false)
  expect(() => parseCommunityManifest(JSON.stringify(manifest))).toThrow()
})
