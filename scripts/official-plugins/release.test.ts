import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

import { packOfficialArchive } from '../../src/main/features/plugins/package/official/archive'
import {
  pinnedReleaseKeys,
  verifyCatalog,
  verifyOfficialRelease
} from '../../src/main/features/plugins/package/official/trust'

const native = generateKeyPairSync('ed25519')
const catalog = generateKeyPairSync('ed25519')
const keys = { native: native.publicKey, catalog: catalog.publicKey }
const sha = '7'.repeat(40)
function run(publicKeys: typeof keys, key: KeyObject | undefined, ...args: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/official-plugins/release.ts', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...process.env,
        PLUGIN_NATIVE_PUBLIC_KEY: publicKeys.native.export({ format: 'pem', type: 'spki' }).toString(),
        PLUGIN_CATALOG_PUBLIC_KEY: publicKeys.catalog.export({ format: 'pem', type: 'spki' }).toString(),
        PLUGIN_SIGNING_KEY: key?.export({ format: 'pem', type: 'pkcs8' }).toString()
      }
    })
  )
}
const cli = run.bind(null, keys)

it('requires both release variables to match their own host pin', () => {
  const pins = pinnedReleaseKeys()
  expect(run(pins, undefined, 'verify-pins')).toEqual({ verified: true })
  expect(() => run({ ...pins, native: pins.catalog }, undefined, 'verify-pins')).toThrow('Unexpected native')
  expect(() => run({ ...pins, catalog: keys.catalog }, undefined, 'verify-pins')).toThrow('Unexpected catalog')
}, 30000)

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-release-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const archive = packOfficialArchive(
    new Map([
      ['plugin.json', readFileSync('plugins/github/plugin.json')],
      ...['server', 'ui'].map(
        (side) => [`com.cherryai.studio/${side}/index.mjs`, Buffer.from('throw new Error("never import")')] as const
      )
    ])
  )
  const path = join(dir, archive.fileName)
  writeFileSync(path, archive.bytes)
  return { archive, path, out: join(dir, 'catalog.json') }
}

it('creates detached signatures and publishes a catalog that the host can renew and revoke', async () => {
  const { archive, path, out } = fixture()
  const { pluginId, version } = archive.manifest
  const metadata = cli(native.privateKey, 'sign', path, sha)
  expect(metadata.tag).toBe(`${pluginId}-v${version}`)
  expect(cli(undefined, 'check', path, sha)).toEqual(metadata)
  expect(cli(catalog.privateKey, 'append', '-', out, path, sha).sequence).toBe(1)
  const input = {
    keys,
    catalog: readFileSync(out),
    bytes: readFileSync(path),
    signature: readFileSync(path + '.jws'),
    request: {
      pluginId,
      version,
      platform: 'darwin-arm64',
      channel: 'stable',
      cherry: '2.3.0',
      sdk: '1.0.0',
      contracts: new Map([['vcs.git', '1.0.0']])
    }
  } as const
  expect((await verifyOfficialRelease(input)).sha256).toBe(archive.sha256)
  const renewed = out + '.new'
  cli(catalog.privateKey, 'renew', out, renewed)
  const previous = readFileSync(renewed)
  expect((await verifyCatalog(previous, keys, input.catalog)).sequence).toBe(2)
  cli(catalog.privateKey, 'revoke', renewed, out + '.revoked', pluginId, archive.sha256)
  await expect(verifyOfficialRelease({ ...input, previous, catalog: readFileSync(out + '.revoked') })).rejects.toThrow(
    'unavailable'
  )
}, 60000)

it('refuses wrong roles, changed source and version reuse without writing a candidate', () => {
  const { path, out } = fixture()
  expect(() => cli(catalog.privateKey, 'sign', path, sha)).toThrow('Wrong native signing key')
  expect(existsSync(path + '.jws')).toBe(false)
  cli(native.privateKey, 'sign', path, sha)
  expect(() => cli(catalog.privateKey, 'append', '-', out, path, 'b'.repeat(40))).toThrow('signature')
  expect(existsSync(out)).toBe(false)
  expect(() => cli(native.privateKey, 'append', '-', out, path, sha)).toThrow('Wrong catalog signing key')
  expect(existsSync(out)).toBe(false)
  cli(catalog.privateKey, 'append', '-', out, path, sha)
  expect(() => cli(catalog.privateKey, 'append', out, out + '.next', path, sha)).toThrow('Invalid release target')
  expect(existsSync(out + '.next')).toBe(false)
}, 60000)
