import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

function example(name: string) {
  const base = JSON.parse(generateSchemas().get('examples/minimal.json')!)
  return JSON.stringify({ ...base, name })
}

async function fixture(name: string, channel: 'community' | 'official') {
  const root = mkdtempSync(join(tmpdir(), 'community-plugin-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const build = join(root, 'build')
  const ui = join(build, 'com.cherryai.studio/ui')
  mkdirSync(ui, { recursive: true })
  writeFileSync(join(ui, 'index.mjs'), 'throw new Error("inspection executed a plugin"); export default {}')
  writeFileSync(join(build, 'plugin.json'), example(name))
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
