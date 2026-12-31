import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FlattenedSign } from 'jose'
import { expect, it, onTestFinished, vi } from 'vitest'
import { parse } from 'yaml'

import { packFixture } from '../../src/main/features/plugins/__tests__/npmFixture'
import type { Catalog } from '../../src/main/features/plugins/package/official/contracts'
import {
  assetUrl,
  catalogHeader,
  maxCatalogBytes,
  pinnedCatalogKey,
  verifyApprovals,
  verifyCatalog,
  verifyOfficialRelease
} from '../../src/main/features/plugins/package/official/trust'
import manifest from './github.example.json'
import { npmMetadata } from './package'

it('starts automatic signing from main because the catalog environment rejects pull request refs', () => {
  const { on } = parse(readFileSync('.github/workflows/plugin-release.yml', 'utf8'))
  expect(on.push?.branches).toEqual(['main'])
  expect(on).not.toHaveProperty('pull_request')
})

it('reconciles schema bumps and plugin releases on the same protected main workflow', () => {
  const { on, jobs } = parse(readFileSync('.github/workflows/plugin-release.yml', 'utf8'))
  expect(on.push.paths).toEqual(
    expect.arrayContaining([
      'packages/agent-plugin-format/src/distribution.json',
      '.github/workflows/plugin-release.yml',
      'plugins/*/plugin.json'
    ])
  )
  expect(jobs.npm.needs).toContain('schemas')
  expect(jobs.schemas.environment).toBe('official-plugin-catalog')
  expect(jobs.publish.strategy).toBeUndefined()
  const schemas = parse(readFileSync('.github/workflows/plugin-schemas.yml', 'utf8'))
  expect(schemas.jobs.publish).toBeUndefined()
})

it('queues schema publication alongside releases without replacing pending catalog revocations', () => {
  const release = parse(readFileSync('.github/workflows/plugin-release.yml', 'utf8'))
  expect(release.concurrency).toMatchObject({ group: 'official-plugin-publication', queue: 'max' })
  expect(release.concurrency['cancel-in-progress']).not.toBe(true)
})

it('scopes pull request schema checks away from unrelated UI, plugin, root, and trial paths', () => {
  const schemas = parse(readFileSync('.github/workflows/plugin-schemas.yml', 'utf8'))
  const paths: string[] = schemas.on.pull_request.paths
  expect(paths).toContain('!scripts/official-plugins/trial*')
  expect(paths.indexOf('!scripts/official-plugins/trial*')).toBeGreaterThan(
    paths.indexOf('scripts/official-plugins/**')
  )
  for (const broad of ['packages/ui/src/**', 'plugins/**', 'package.json', 'pnpm-lock.yaml', 'vitest.config.ts']) {
    expect(paths).not.toContain(broad)
  }
})

const other = generateKeyPairSync('ed25519')
const catalog = generateKeyPairSync('ed25519')
const key = catalog.publicKey
const sha = '7'.repeat(40)
function run(publicKey: KeyObject, key: KeyObject | undefined, ...args: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/official-plugins/release.ts', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...process.env,
        PLUGIN_CATALOG_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
        PLUGIN_SIGNING_KEY: key?.export({ format: 'pem', type: 'pkcs8' }).toString()
      }
    })
  )
}
async function checkpoint(path: string, value: Catalog) {
  const signed = await new FlattenedSign(Buffer.from(JSON.stringify(value)))
    .setProtectedHeader(catalogHeader)
    .sign(catalog.privateKey)
  writeFileSync(path, JSON.stringify(signed))
}

const cli = run.bind(null, catalog.publicKey)

it('requires the protected variable to match the host catalog pin', () => {
  expect(run(pinnedCatalogKey(), undefined, 'verify-pin')).toEqual({ verified: true })
  expect(() => run(catalog.publicKey, undefined, 'verify-pin')).toThrow('Unexpected catalog')
}, 30000)

function fixture(source = 'throw new Error("never import"); export default {}', version = manifest.version) {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-release-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const archive = packFixture(
    new Map([
      ['plugin.json', Buffer.from(JSON.stringify({ ...manifest, version }))],
      ['com.cherryai.studio/server/index.mjs', Buffer.from(source)]
    ]),
    npmMetadata({ pluginId: manifest.name, version }, sha)
  )
  const path = join(dir, 'package.tgz')
  writeFileSync(path, archive.bytes)
  return { archive, path, out: join(dir, 'catalog.json') }
}

it('refuses to publish an independently built module with an unsupported import', () => {
  const { path } = fixture('import main from "@main/application"; export default main')
  expect(() => cli(undefined, 'check', path, sha)).toThrow('Unexpected external import')
}, 30000)

it('checks an npm tarball and publishes a catalog that the host can renew and revoke', async () => {
  const { archive, path, out } = fixture()
  const { pluginId, version } = archive.manifest
  const metadata = cli(undefined, 'check', path, sha)
  expect(metadata.name).toBe('@cherrystudio/official-github')
  expect(metadata.integrity).toMatch(/^sha512-/)
  expect(cli(catalog.privateKey, 'append', '-', out, path, sha).sequence).toBe(1)
  const input = {
    key,
    catalog: readFileSync(out),
    bytes: readFileSync(path),
    request: {
      pluginId,
      version,
      platform: 'darwin-arm64',
      channel: 'stable',
      cherry: '2.3.0',
      sdk: '1.0.0'
    }
  } as const
  expect((await verifyOfficialRelease(input)).integrity).toBe(archive.integrity)
  const renewed = out + '.new'
  const expired = { ...(await verifyCatalog(input.catalog, key)), expiresAt: 1 }
  await checkpoint(out, expired)
  cli(catalog.privateKey, 'renew', out, renewed)
  const previous = readFileSync(renewed)
  const refreshed = await verifyCatalog(previous, key, readFileSync(out))
  expect(refreshed.sequence).toBe(2)
  expect(refreshed.expiresAt).toBeGreaterThan(expired.expiresAt)
  cli(catalog.privateKey, 'revoke', renewed, out + '.revoked', pluginId, archive.integrity)
  expect(() => cli(catalog.privateKey, 'append', out + '.revoked', out + '.retry', path, sha)).toThrow('unavailable')
  await expect(verifyOfficialRelease({ ...input, previous, catalog: readFileSync(out + '.revoked') })).rejects.toThrow(
    'unavailable'
  )
}, 60000)

it('replays a confirmed revocation without changing the signed catalog or accepting stale policy', async () => {
  const { archive, path, out } = fixture()
  const { pluginId } = archive.manifest
  const revoked = out + '.revoked'
  const retry = out + '.retry'
  cli(catalog.privateKey, 'append', '-', out, path, sha)
  const result = cli(catalog.privateKey, 'revoke', out, revoked, pluginId, archive.integrity)
  expect(() => cli(catalog.privateKey, 'revoke', revoked, retry, 'cherry.other', archive.integrity)).toThrow()
  expect(cli(catalog.privateKey, 'revoke', revoked, retry, pluginId, archive.integrity)).toEqual(result)
  expect(readFileSync(retry)).toEqual(readFileSync(revoked))
}, 60000)

it('appends multiple plugins in one catalog sequence and replays idempotently', async () => {
  const first = fixture('export default { a: 1 }', '1.0.0')
  const second = fixture('export default { b: 2 }', '1.1.0')
  const result = cli(catalog.privateKey, 'append', '-', first.out, first.path, sha, second.path, sha)
  expect(result.sequence).toBe(1)
  const parsed = await verifyCatalog(readFileSync(first.out), key)
  expect(parsed.releases.map((r) => r.version)).toEqual(['1.0.0', '1.1.0'])
  expect(
    cli(catalog.privateKey, 'append', first.out, first.out + '.retry', first.path, sha, second.path, sha).sequence
  ).toBe(1)
  expect(readFileSync(first.out + '.retry')).toEqual(readFileSync(first.out))
}, 60000)

it('replays an identical append but rejects other sources, signing keys or bytes for the same version', () => {
  const { path, out } = fixture()
  expect(() => cli(catalog.privateKey, 'append', '-', out, path, 'b'.repeat(40))).toThrow('identity')
  expect(() => cli(other.privateKey, 'append', '-', out, path, sha)).toThrow('Wrong catalog signing key')
  expect(existsSync(out)).toBe(false)
  cli(catalog.privateKey, 'append', '-', out, path, sha)
  expect(cli(catalog.privateKey, 'append', out, out + '.retry', path, sha).sequence).toBe(1)
  expect(readFileSync(out + '.retry')).toEqual(readFileSync(out))
  const changed = fixture('export default { changed: true }')
  expect(() => cli(catalog.privateKey, 'append', out, out + '.next', changed.path, sha)).toThrow(
    'Invalid release target'
  )
  expect(existsSync(out + '.next')).toBe(false)
}, 60000)

it('raises the floor only to a published version and keeps it on rollback attempts', async () => {
  const { archive, path, out } = fixture()
  const { pluginId, version } = archive.manifest
  cli(catalog.privateKey, 'append', '-', out, path, sha)
  const current = await verifyCatalog(readFileSync(out), key)
  const next = '2.0.0'
  current.releases.push({ ...current.releases[0], version: next, assetUrl: assetUrl({ pluginId, version: next }) })
  await checkpoint(out, current)
  const raised = out + '.raised'
  expect(() => cli(catalog.privateKey, 'floor', out, raised, pluginId, '3.0.0')).toThrow('Unknown floor')
  cli(catalog.privateKey, 'floor', out, raised, pluginId, next)
  expect((await verifyCatalog(readFileSync(raised), key, readFileSync(out))).minimumSafeVersions[pluginId]).toBe(next)
  expect(() => cli(catalog.privateKey, 'floor', raised, out + '.lower', pluginId, version)).toThrow('rollback')
  expect(existsSync(out + '.lower')).toBe(false)
}, 60000)

it('rejects an append that would consume emergency revocation space', async () => {
  const { archive, path, out } = fixture()
  const { pluginId } = archive.manifest
  cli(catalog.privateKey, 'append', '-', out, path, sha)
  const current = await verifyCatalog(readFileSync(out), key)
  const [release] = current.releases
  // Fill most of the base64url payload while leaving room for a single revocation.
  const length = Math.floor((maxCatalogBytes * 0.75 * 0.9) / Buffer.byteLength(JSON.stringify(release)))
  current.releases = Array.from({ length }, (_, i) => {
    const version = '0.1.' + i
    return {
      ...release,
      version,
      assetUrl: assetUrl({ pluginId, version }),
      integrity: 'sha512-' + Buffer.from(i.toString(16).padStart(128, '0'), 'hex').toString('base64')
    }
  })
  await checkpoint(out, current)
  expect(() => cli(catalog.privateKey, 'append', out, out + '.full', path, sha)).toThrow('revocation')
  expect(existsSync(out + '.full')).toBe(false)
  cli(catalog.privateKey, 'revoke', out, out + '.revoked', pluginId, current.releases[0].integrity)
}, 60000)

it('binds carried approvals to a new sequence and drops revoked or mismatched archives', async () => {
  const { path, out, archive } = fixture()
  const { pluginId, version } = archive.manifest
  const decision = { pluginId, version, integrity: archive.integrity, live: true }
  const sign = cli.bind(null, catalog.privateKey)
  sign('append', '-', out, path, sha)
  const original = readFileSync(out)
  const proof = out + '.approvals'
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  vi.stubEnv('PLUGIN_APPROVALS', JSON.stringify([{ ...decision, version: '2.0.0' }]))
  expect(() => sign('approvals', out, proof)).toThrow('Unavailable approval target')
  vi.stubEnv('PLUGIN_APPROVALS', JSON.stringify([{ ...decision, worker: true }]))
  expect(() => sign('approvals', out, proof)).toThrow(/worker/)
  vi.stubEnv('PLUGIN_APPROVALS', JSON.stringify([decision]))
  sign('approvals', out, proof)
  expect(await verifyApprovals(readFileSync(proof), key, await verifyCatalog(original, key))).toEqual({
    sequence: 1,
    entries: [decision]
  })
  vi.stubEnv('PLUGIN_APPROVALS', '')
  const renewed = out + '.new'
  sign('renew', out, renewed)
  sign('approvals', renewed, proof + '.new', out, proof)
  const current = await verifyCatalog(readFileSync(renewed), key, original)
  await expect(verifyApprovals(readFileSync(proof), key, current)).rejects.toThrow('Stale')
  expect(await verifyApprovals(readFileSync(proof + '.new'), key, current)).toEqual({
    sequence: 2,
    entries: [decision]
  })
  const revoked = out + '.revoked'
  sign('revoke', renewed, revoked, pluginId, archive.integrity)
  sign('approvals', revoked, proof + '.revoked', renewed, proof + '.new')
  const next = await verifyCatalog(readFileSync(revoked), key, readFileSync(renewed))
  expect(await verifyApprovals(readFileSync(proof + '.revoked'), key, next)).toEqual({ sequence: 3, entries: [] })
}, 60000)
