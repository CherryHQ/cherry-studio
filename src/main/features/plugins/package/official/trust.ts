import { createHash, createPublicKey, type KeyObject } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { Ajv2020 } from 'ajv/dist/2020'
import { flattenedVerify } from 'jose'
import semver from 'semver'
import * as z from 'zod'

import { inspectOfficialArchive, maxArchiveBytes } from './archive'
import { type Catalog, catalogSchema, distributionRepo, type Release } from './contracts'
import { type PluginTarget, readOfficialJson } from './manifest'

export const maxCatalogBytes = 2 * 1024 * 1024
export const maxSignatureBytes = 1024
export const catalogUrl = `https://raw.githubusercontent.com/${distributionRepo}/catalog/catalog.json`
const validate = new Ajv2020({ ownProperties: true }).compile<Catalog>(catalogSchema)
const header = { alg: 'Ed25519' }
export const headers = {
  native: { ...header, typ: 'cherry-native-v1' },
  catalog: { ...header, typ: 'cherry-catalog-v1' }
} as const
const encoded = z.string().regex(/^[A-Za-z0-9_-]+$/)
const detached = z.strictObject({ protected: encoded, signature: encoded })
const envelope = detached.extend({ payload: encoded })

type Archive = ReturnType<typeof inspectOfficialArchive>
export interface ReleaseKeys {
  readonly native: KeyObject
  readonly catalog: KeyObject
}

// Changes to these SPKI pins require a reviewed host release. Neither the catalog nor CI can replace them.
export function pinnedReleaseKeys(): ReleaseKeys {
  const spki = (base64: string) => createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' })
  return {
    native: spki('MCowBQYDK2VwAyEAWrAWl/O/Da9/U4AvzF1NB3giKJYUN+G4wcg6U0S8M5M='),
    catalog: spki('MCowBQYDK2VwAyEAVgLKZ55ZNxeQJaPazl/LMjiWDdGqFjRuUdkBqzEbwV0=')
  }
}

export function releaseTag({ pluginId, version }: Pick<Release, 'pluginId' | 'version'>) {
  return `${pluginId}-v${version}`
}

export function assetUrl(release: Pick<Release, 'pluginId' | 'version'>) {
  return `https://github.com/${distributionRepo}/releases/download/${releaseTag(release)}/${release.pluginId}-${release.version}.cherry`
}

// The archive inspector orders paths and constructs each row with a fixed field order.
export function nativePayload({ manifest: { pluginId, version }, inventory }: Archive, sourceSha: string) {
  return Buffer.from(JSON.stringify({ pluginId, version, sourceSha, inventory }))
}

export function capabilityDigest({ manifest: { extension } }: Archive) {
  const access = {
    hostAccess: [...extension.hostAccess].sort(),
    native: Object.keys(extension.native).sort(),
    hosted: Object.keys(extension.contributes?.mcpServers ?? {}).sort()
  }
  return createHash('sha256').update(JSON.stringify(access)).digest('hex')
}

async function authenticate(role: keyof ReleaseKeys, signed: z.infer<typeof envelope>, keys: ReleaseKeys) {
  for (const key of [keys.native, keys.catalog]) {
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519')
      throw new Error('Expected pinned public Ed25519 keys')
  }
  if (keys.native.equals(keys.catalog)) throw new Error('Signing roles require distinct keys')
  const expected = headers[role]
  if (signed.protected !== Buffer.from(JSON.stringify(expected)).toString('base64url'))
    throw new Error('Unexpected signature header')
  if (Buffer.from(signed.signature, 'base64url').toString('base64url') !== signed.signature)
    throw new Error('Noncanonical signature')
  const { payload } = await flattenedVerify(signed, keys[role], { algorithms: [expected.alg] })
  return payload
}

function checkCatalog(value: unknown) {
  if (!validate(value)) throw new Error('Invalid release catalog')
  const seen = new Set<string>()
  for (const release of value.releases) {
    const { version, pluginId, engines } = release
    const tag = releaseTag(release)
    if (
      seen.has(tag) ||
      release.assetUrl !== assetUrl(release) ||
      release.length > maxArchiveBytes ||
      semver.valid(version) !== version ||
      !(pluginId in value.minimumSafeVersions) ||
      !semver.validRange(engines.cherry) ||
      !semver.validRange(engines.sdk) ||
      (release.channel === 'stable' && semver.prerelease(version))
    )
      throw new Error('Invalid release target')
    seen.add(tag)
  }
  for (const version of Object.values(value.minimumSafeVersions)) {
    if (semver.valid(version) !== version) throw new Error('Invalid security floor')
  }
  return value
}

function revoked(catalog: Catalog, item: Catalog['revocations'][number]) {
  return catalog.revocations.some((r) => r.pluginId === item.pluginId && r.sha256 === item.sha256)
}

// A cached, expired catalog still constrains the next update. Never use it for admission.
export async function readCatalogCheckpoint(raw: Uint8Array, keys: ReleaseKeys) {
  const signed = envelope.parse(readOfficialJson(raw, maxCatalogBytes))
  const bytes = await authenticate('catalog', signed, keys)
  return checkCatalog(readOfficialJson(bytes, maxCatalogBytes))
}

function checkProgress(current: Catalog, previous: Catalog) {
  if (
    current.sequence < previous.sequence ||
    (current.sequence === previous.sequence && !isDeepStrictEqual(current, previous))
  ) {
    throw new Error('Catalog sequence rollback or conflict')
  }
  for (const [id, floor] of Object.entries(previous.minimumSafeVersions)) {
    const next = current.minimumSafeVersions[id]
    if (!next || semver.lt(next, floor)) throw new Error('Security floor rollback')
  }
  if (previous.revocations.some((item) => !revoked(current, item))) throw new Error('Revocation rollback')
  // Retain old targets, including revoked versions, so deletion cannot reset the digest pin.
  const targets = new Map(current.releases.map((r) => [releaseTag(r), r]))
  for (const release of previous.releases) {
    if (!isDeepStrictEqual(release, targets.get(releaseTag(release)))) throw new Error('Removed or replaced release')
  }
}

export function isCatalogExpired(catalog: Catalog) {
  return catalog.expiresAt <= Date.now() / 1000
}

export async function verifyCatalog(raw: Uint8Array, keys: ReleaseKeys, previous?: Uint8Array) {
  const current = await readCatalogCheckpoint(raw, keys)
  if (previous) checkProgress(current, await readCatalogCheckpoint(previous, keys))
  if (isCatalogExpired(current)) throw new Error('Expired catalog')
  return current
}

export async function verifyNativeSignature(
  archive: Archive,
  sourceSha: string,
  signature: Uint8Array,
  keys: ReleaseKeys
) {
  const signed = detached.parse(readOfficialJson(signature, maxSignatureBytes))
  await authenticate('native', { ...signed, payload: nativePayload(archive, sourceSha).toString('base64url') }, keys)
}

export interface ReleaseRequest extends PluginTarget {
  pluginId: string
  version: string
  channel: Release['channel']
  platform: Exclude<Release['platform'], 'universal'>
}

export type ReleaseUse = 'admission' | 'resume'

/** Only the committed, enabled installation may resume from its authenticated local checkpoint. */
export async function verifyOfficialRelease(
  input: {
    keys: ReleaseKeys
    catalog: Uint8Array
    previous?: Uint8Array
    request: ReleaseRequest
    bytes: Uint8Array
    signature: Uint8Array
  },
  use: ReleaseUse = 'admission'
) {
  const { keys, request, bytes, signature } = input
  const current =
    use === 'resume' && !input.previous
      ? await readCatalogCheckpoint(input.catalog, keys)
      : await verifyCatalog(input.catalog, keys, input.previous)
  const release = selectRelease(current, request)
  if (bytes.byteLength !== release.length) throw new Error('Release length mismatch')
  const archive = inspectOfficialArchive(bytes, { sha256: release.sha256, target: request })
  const { manifest } = archive
  if (
    manifest.pluginId !== release.pluginId ||
    manifest.version !== release.version ||
    !isDeepStrictEqual(manifest.extension.engines, release.engines) ||
    capabilityDigest(archive) !== release.capabilityDigest
  ) {
    throw new Error('Release metadata mismatch')
  }
  await verifyNativeSignature(archive, release.sourceSha, signature, keys)
  return { ...archive, release }
}

export function selectRelease(current: Catalog, request: ReleaseRequest) {
  const release = current.releases.find((r) => r.pluginId === request.pluginId && r.version === request.version)
  if (
    !release ||
    release.channel !== request.channel ||
    (release.platform !== 'universal' && release.platform !== request.platform) ||
    revoked(current, release) ||
    semver.lt(release.version, current.minimumSafeVersions[release.pluginId])
  ) {
    throw new Error('Release unavailable')
  }
  return release
}
