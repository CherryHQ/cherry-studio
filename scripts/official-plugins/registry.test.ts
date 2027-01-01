import { createHash } from 'node:crypto'

import { expect, it, onTestFinished, vi } from 'vitest'

import { inspectCommunityPackage, previewCommunityPackage } from '@cherrystudio/agent-plugin-format/community'

import { npmFixture } from '../../src/main/features/plugins/__tests__/npmFixture'
import { buildIndex, pluginIdFor, resolvePin } from './registry'
import { generateSchemas } from './schemas'

const name = '@alice/cherry-plugin-notes'
const manifest = JSON.parse(generateSchemas(true).get('examples/community.json')!)
const bytes = npmFixture(
  new Map([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))],
    ['com.cherryai.studio/server/index.mjs', Buffer.from('throw new Error("do not run"); export default {}')]
  ]),
  { name, version: '1.0.0' }
)
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
const target = { cherry: '2.3.0', sdk: '1.0.0' }

function registry() {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ name, version: '1.0.0', dist: { integrity, tarball: 'https://example.invalid/untrusted' } })
    )
    .mockResolvedValueOnce(new Response(new Uint8Array(bytes)))
  vi.stubGlobal('fetch', fetcher)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  return fetcher
}

it('resolves npm latest to the inspected artifact and never follows metadata URLs', async () => {
  const fetcher = registry()
  const pin = await resolvePin(name)
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://registry.npmjs.org/@alice%2fcherry-plugin-notes/latest',
    'https://registry.npmjs.org/@alice/cherry-plugin-notes/-/cherry-plugin-notes-1.0.0.tgz'
  ])
  expect(pin).toMatchObject({
    pluginId: 'alice.notes',
    package: name,
    version: '1.0.0',
    integrity,
    hostAccess: [],
    format: 2,
    entries: ['server']
  })
  expect(previewCommunityPackage('alice.notes', pin, bytes, target)).toEqual({ source: 'community', ...pin })
  expect(() =>
    previewCommunityPackage('alice.notes', { ...pin, hostAccess: ['agent.sessions.create'] }, bytes, target)
  ).toThrow('differs')
  expect(() => previewCommunityPackage('alice.notes', { ...pin, version: '2.0.0' }, bytes, target)).toThrow('differs')
  expect(() => previewCommunityPackage('bob.notes', pin, bytes, target)).toThrow('Unexpected community plugin')
  expect(() => previewCommunityPackage('alice.notes', pin, bytes.subarray(1), target)).toThrow('integrity')
  expect(() => previewCommunityPackage('alice.notes', { ...pin, source: 'official' }, bytes, target)).toThrow()
})

it('rejects unrelated names and version substitution before downloading a tarball', async () => {
  const fetcher = registry()
  for (const input of [
    '@alice/cherry-plugin-../x',
    '@alice/cherry-plugin-foo?x',
    '@alice.notes/cherry-plugin-x',
    '@cherry/cherry-plugin-notes',
    '@cherrystudio/official-github',
    'git+https://example.invalid'
  ]) {
    expect(() => pluginIdFor(input)).toThrow()
  }
  await expect(resolvePin(name, '2.0.0')).rejects.toThrow('Unexpected npm')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('keeps reviewed identities on removal, locks equal versions and emits active pins in stable order', () => {
  const pin = inspectCommunityPackage(bytes, integrity)
  const old = new Map([[pin.pluginId, { listed: true, pin }]])
  const update = (version: string, listed = true) => new Map([[pin.pluginId, { listed, pin: { ...pin, version } }]])
  expect(() => buildIndex(new Map(), old)).toThrow('Unlist')
  expect(() => buildIndex(update('0.9.0'), old)).toThrow('new version')
  expect(() =>
    buildIndex(
      new Map([[pin.pluginId, { listed: true, pin: { ...pin, integrity: 'sha512-' + 'A'.repeat(86) + '==' } }]]),
      old
    )
  ).toThrow('new version')
  expect(buildIndex(old, old).format).toBe(2)
  const unlisted = update('1.0.0', false)
  expect(buildIndex(unlisted, old).plugins).toEqual([])
  expect(() => buildIndex(update('999.0.0', false), old)).toThrow('reviewed pin')
  expect(() => buildIndex(update('999.0.0', false), unlisted)).toThrow('reviewed pin')
  expect(() => buildIndex(unlisted, new Map())).toThrow('reviewed pin')
  expect(buildIndex(update('1.0.1'), unlisted).plugins[0].version).toBe('1.0.1')
  const bob = { ...pin, pluginId: 'bob.notes', package: '@bob/cherry-plugin-notes' }
  const proposed = update('1.0.1').set(bob.pluginId, { listed: true, pin: bob })
  expect(buildIndex(proposed, old).plugins.map((p) => p.version)).toEqual(['1.0.1', '1.0.0'])
  expect(buildIndex(new Map([...proposed].reverse()), old)).toEqual(buildIndex(proposed, old))
})

it('rejects a legacy or unknown pin without upgrading its claims', () => {
  const pin = inspectCommunityPackage(bytes, integrity)
  for (const format of [undefined, 3]) {
    const old = Object.freeze({ ...pin, format, entries: ['ui'], hostedServers: ['review'] })
    expect(() => previewCommunityPackage('alice.notes', old, bytes, target)).toThrow('Unsupported community pin')
  }
})
