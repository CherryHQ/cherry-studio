import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { parseOfficialManifest } from '../package/official/manifest'

const key = 'com.cherryai.studio'
const extension = {
  $schema: 'https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/schema-v1.0.0/extension.schema.json',
  engines: { sdk: '^1.0.0', cherry: '>=2.3.0 <3' },
  native: { ui: './com.cherryai.studio/ui/index.mjs' },
  hostAccess: ['agent.context.provide']
}
const root = {
  $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
  name: 'cherry.sample',
  version: '1.0.0',
  extensions: { [key]: extension }
}
const target = { sdk: '1.1.0', cherry: '2.3.1', contracts: new Map([['sample.domain', '1.2.0']]) }
const path = '/extensions/' + key

function manifest(overrides: object) {
  return JSON.stringify({ ...root, extensions: { [key]: { ...extension, ...overrides } } })
}

describe('official plugin manifest', () => {
  it('pins the exact upstream Agent Plugins 1.1.0 schema bytes', () => {
    const bytes = readFileSync(new URL('../package/official/agentPlugins.schema.json', import.meta.url))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      '58edf739f599ba05c7faa4d62eca1895131d12bbf95b22ada92d76a0d70968e3'
    )
  })

  it('derives identity from the root and accepts both UI-only and hosted manifests', () => {
    expect(parseOfficialManifest(manifest({}), target)).toEqual({
      pluginId: 'cherry.sample',
      version: '1.0.0',
      extension
    })
    const hosted = {
      native: { server: './com.cherryai.studio/server/index.mjs' },
      contracts: { 'sample.domain': '^1.0.0' },
      contributes: { mcpServers: { review: { kind: 'hosted' } } }
    }
    expect(parseOfficialManifest(manifest(hosted), target).extension).toEqual({ ...extension, ...hosted })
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

  it('rejects unknown contracts, unsafe entry paths and undeclared access at the extension boundary', () => {
    for (const [change, pointer] of [
      [{ $schema: 'https://example.org/v2' }, '/$schema'],
      [{ native: {} }, '/native'],
      [{ native: { ui: './../index.mjs' } }, '/native/ui'],
      [{ native: { main: './index.mjs' } }, '/native/main'],
      [{ hostAccess: ['unknown'] }, '/hostAccess/0'],
      [{ hostAccess: ['agent.context.provide', 'agent.context.provide'] }, '/hostAccess'],
      [{ contracts: { sample: 'broken' } }, '/contracts/sample'],
      [{ contributes: { mcpServers: { review: { kind: 'hosted' } } } }, '/native/server']
    ] as const) {
      expect(() => parseOfficialManifest(manifest(change))).toThrow(
        expect.objectContaining({ stage: 'extension', pointer: path + pointer })
      )
    }
  })

  it('checks host engines and named contracts against the selected target', () => {
    for (const [change, pointer] of [
      [{ engines: { ...extension.engines, sdk: '^2' } }, '/engines/sdk'],
      [{ engines: { ...extension.engines, cherry: '<2' } }, '/engines/cherry'],
      [{ contracts: { 'sample.domain': '^3' } }, '/contracts/sample.domain'],
      [{ contracts: { missing: '*' } }, '/contracts/missing']
    ] as const) {
      expect(() => parseOfficialManifest(manifest(change), target)).toThrow(
        expect.objectContaining({ stage: 'compatibility', pointer: path + pointer })
      )
    }
  })
})
