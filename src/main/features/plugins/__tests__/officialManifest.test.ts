import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import semver from 'semver'
import { describe, expect, it } from 'vitest'

import { hostAccessMinSdk, hostSdkVersion, requestedAccess } from '@cherrystudio/agent-plugin-format/extension'
import { assertCapabilityEngines, parseOfficialManifest } from '@cherrystudio/agent-plugin-format/manifest'

const key = 'com.cherryai.studio'
const extension = {
  $schema:
    'https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/refs/tags/schema-v1.0.0/extension.schema.json',
  engines: { sdk: '^1.0.0', cherry: '>=2.3.0 <3' },
  native: { server: './com.cherryai.studio/server/index.mjs' },
  hostAccess: ['agent.context.provide']
}
const root = {
  $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
  name: 'cherry.sample',
  version: '1.0.0',
  extensions: { [key]: extension }
}
const target = { sdk: '1.0.0', cherry: '2.3.1' }
const path = '/extensions/' + key

function manifest(overrides: object) {
  return JSON.stringify({ ...root, extensions: { [key]: { ...extension, ...overrides } } })
}

describe('official plugin manifest', () => {
  it('pins the exact upstream Agent Plugins 1.1.0 schema bytes', () => {
    const bytes = readFileSync(
      new URL('../../../../../packages/agent-plugin-format/src/agentPlugins.schema.json', import.meta.url)
    )
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      '58edf739f599ba05c7faa4d62eca1895131d12bbf95b22ada92d76a0d70968e3'
    )
  })

  it('derives server identity from the root', () => {
    expect(parseOfficialManifest(manifest({}), target)).toEqual({
      pluginId: 'cherry.sample',
      version: '1.0.0',
      extension
    })
  })

  it('detects repeated decoded keys before projection and escapes JSON pointers', () => {
    const text = manifest({}).replace(
      '"hostAccess"',
      String.raw`"contributes":{"mcpServers":{"a~/":{},"a~\u002f":{}}},"hostAccess"`
    )
    expect(() => parseOfficialManifest(text)).toThrow(
      expect.objectContaining({ stage: 'json', pointer: path + '/contributes/mcpServers/a~0~1' })
    )
    expect(() => parseOfficialManifest('{"name":1,"name":2}')).toThrow('Duplicate key')
    expect(() => parseOfficialManifest('{"name":1,}')).toThrow('Invalid JSON')
    expect(() => parseOfficialManifest('['.repeat(10000) + ']'.repeat(10000))).toThrow('Excessive nesting')
    expect(() => parseOfficialManifest(' '.repeat(256 * 1024) + manifest({}))).toThrow('256 KiB')
  })

  it('checks sibling namespace keys before projecting the native extension', () => {
    const withSibling = (name: string) => JSON.stringify({ ...root, extensions: { ...root.extensions, [name]: {} } })
    expect(parseOfficialManifest(withSibling('org.example.my-tool')).extension).toEqual(extension)
    for (const bad of ['invalid/key', 'com..example', '__proto__', 'local', 'org.-example', 'org.example-']) {
      expect(() => parseOfficialManifest(withSibling(bad))).toThrow(
        expect.objectContaining({ stage: 'root', pointer: '/extensions/' + bad.replace('/', '~1') })
      )
    }
  })

  it('reports invalid UTF-8 at the JSON root before decoding replacement characters', () => {
    const bytes = Buffer.from(JSON.stringify({ ...root, displayName: '!' }))
    bytes[bytes.indexOf('!')] = 0xff
    expect(() => parseOfficialManifest(bytes)).toThrow(expect.objectContaining({ stage: 'json', pointer: '' }))
  })

  it('reports root failures without accepting another namespace, legacy format or reserved owner', () => {
    for (const [fields, pointer] of [
      [{ name: 'builtin.sample' }, '/name'],
      [{ name: 'cherry.a--b' }, '/name'],
      [{ version: '01.2.3' }, '/version'],
      [{ version: '1.0.0-rc.9007199254740992' }, '/version'],
      [{ version: undefined }, '/version'],
      [{ $schema: 'https://invalid.example' }, '/$schema'],
      [{ official: true }, '/official'],
      [{ extensions: { 'example.org': extension } }, path]
    ] as const) {
      expect(() => parseOfficialManifest(JSON.stringify({ ...root, ...fields }))).toThrow(
        expect.objectContaining({ stage: 'root', pointer })
      )
    }
  })

  it('rejects obsolete contracts, unsafe entry paths and undeclared access at the extension boundary', () => {
    for (const [change, pointer] of [
      [{ $schema: 'https://example.org/v2' }, '/$schema'],
      [{ native: {} }, '/native/server'],
      [{ native: { server: './../index.mjs' } }, '/native/server'],
      [{ native: { ...extension.native, ui: './com.cherryai.studio/ui/index.mjs' } }, '/native/ui'],
      [{ native: { ...extension.native, main: './index.mjs' } }, '/native/main'],
      [{ hostAccess: ['unknown'] }, '/hostAccess/0'],
      [{ hostAccess: ['agent.context.provide', 'agent.context.provide'] }, '/hostAccess'],
      [{ contracts: { 'vcs.git': '^1.0.0' } }, '/contracts'],
      [{ engines: { ...extension.engines, sdk: 'broken' } }, '/engines/sdk'],
      [{ contributes: { mcpServers: { review: { kind: 'hosted' } } } }, '/contributes']
    ] as const) {
      expect(() => parseOfficialManifest(manifest(change))).toThrow(
        expect.objectContaining({ stage: 'extension', pointer: path + pointer })
      )
    }
  })

  it('accepts additive v1 schema tags offline only at the canonical extension path', () => {
    const at = (tag: string) => extension.$schema.replace('schema-v1.0.0', tag)
    for (const tag of ['schema-v1.0.1', 'schema-v1.15.2']) {
      const $schema = at(tag)
      expect(parseOfficialManifest(manifest({ $schema })).extension.$schema).toBe($schema)
    }
    for (const $schema of [
      at('schema-v2.0.0'),
      at('schema-v1.01.0'),
      at('schema-v1.0.0-rc.1'),
      extension.$schema.replace('refs/tags', 'refs/heads'),
      extension.$schema + '?tag=v1'
    ]) {
      expect(() => parseOfficialManifest(manifest({ $schema }))).toThrow(
        expect.objectContaining({ pointer: path + '/$schema' })
      )
    }
  })

  it('reports the missing permission list before evaluating Worker dependencies', () => {
    expect(() => parseOfficialManifest(manifest({ hostAccess: undefined }))).toThrow(
      expect.objectContaining({ pointer: path + '/hostAccess' })
    )
  })

  it('distinguishes empty version sets from target incompatibility, including alternative ranges', () => {
    for (const sdk of ['1.2.3.4', '>=3 <2', '>1.0.0 <1.0.1', '>2 <1 || <0']) {
      expect(() => parseOfficialManifest(manifest({ engines: { ...extension.engines, sdk } }))).toThrow(
        expect.objectContaining({ stage: 'extension', pointer: path + '/engines/sdk' })
      )
    }
    const either = manifest({ engines: { ...extension.engines, sdk: '>=3 <2 || ^4' } })
    expect(parseOfficialManifest(either).version).toBe(root.version)
    expect(() => parseOfficialManifest(either, target)).toThrow(expect.objectContaining({ stage: 'compatibility' }))
  })

  it('checks host and SDK engines against the selected target', () => {
    for (const [change, pointer] of [
      [{ engines: { ...extension.engines, sdk: '^2' } }, '/engines/sdk'],
      [{ engines: { ...extension.engines, cherry: '<2' } }, '/engines/cherry']
    ] as const) {
      expect(() => parseOfficialManifest(manifest(change), target)).toThrow(
        expect.objectContaining({ stage: 'compatibility', pointer: path + pointer })
      )
    }
  })

  it('requires engines.sdk to match the minimum SDK version of every requested hostAccess capability', () => {
    for (const access of requestedAccess.options) {
      expect(semver.valid(hostAccessMinSdk[access])).toBe(hostAccessMinSdk[access])
      expect(semver.lte(hostAccessMinSdk[access], hostSdkVersion)).toBe(true)
    }

    for (const sdk of ['^1.0.0', '^1', '>=1.0.0 <2', '^1.0.0 || ^1.1.0']) {
      expect(() =>
        assertCapabilityEngines({
          engines: { ...extension.engines, sdk },
          hostAccess: ['agent.context.provide', 'model.generate']
        })
      ).toThrow(
        expect.objectContaining({
          stage: 'compatibility',
          pointer: path + '/engines/sdk',
          message: expect.stringMatching(/1\.1\.0.*model\.generate/)
        })
      )
    }

    for (const sdk of ['^1.1.0', '>=1.1.0 <2', '>=3 <2 || ^1.1.0']) {
      expect(() =>
        assertCapabilityEngines({
          engines: { ...extension.engines, sdk },
          hostAccess: ['agent.context.provide', 'model.generate', 'model.image.generate']
        })
      ).not.toThrow()
    }

    // Current host accepts both 1.0.0 and 1.1.0 plugins; a 1.0.0 host rejects a 1.1.0 plugin before activation.
    const modelPlugin = manifest({
      engines: { ...extension.engines, sdk: '^1.1.0' },
      hostAccess: ['agent.context.provide', 'model.generate']
    })
    expect(parseOfficialManifest(manifest({}), { sdk: hostSdkVersion, cherry: '2.3.1' }).version).toBe('1.0.0')
    expect(parseOfficialManifest(modelPlugin, { sdk: hostSdkVersion, cherry: '2.3.1' }).version).toBe('1.0.0')
    expect(() => parseOfficialManifest(modelPlugin, { sdk: '1.0.0', cherry: '2.3.1' })).toThrow(
      expect.objectContaining({ stage: 'compatibility', pointer: path + '/engines/sdk' })
    )

    // workers.protocol = 2 requires engines.sdk >= 1.2.0 so 1.1.0 hosts skip protocol-2 releases cleanly.
    const protocol2Workers = {
      protocol: 2 as const,
      views: [{ id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' }]
    }
    for (const sdk of ['^1.0.0', '^1.1.0', '>=1.1.0 <2']) {
      expect(() =>
        assertCapabilityEngines({
          engines: { ...extension.engines, sdk },
          hostAccess: ['ui.worker'],
          workers: protocol2Workers
        })
      ).toThrow(
        expect.objectContaining({
          stage: 'compatibility',
          pointer: path + '/engines/sdk',
          message: expect.stringMatching(/1\.2\.0.*workers\.protocol = 2/)
        })
      )
    }
    expect(() =>
      assertCapabilityEngines({
        engines: { ...extension.engines, sdk: '^1.2.0' },
        hostAccess: ['ui.worker'],
        workers: protocol2Workers
      })
    ).not.toThrow()
    const v2Plugin = manifest({
      engines: { ...extension.engines, sdk: '^1.2.0' },
      hostAccess: ['ui.worker'],
      workers: protocol2Workers
    })
    expect(parseOfficialManifest(v2Plugin, { sdk: hostSdkVersion, cherry: '2.3.1' }).version).toBe('1.0.0')
    expect(() => parseOfficialManifest(v2Plugin, { sdk: '1.1.0', cherry: '2.3.1' })).toThrow(
      expect.objectContaining({ stage: 'compatibility', pointer: path + '/engines/sdk' })
    )
  })
})
