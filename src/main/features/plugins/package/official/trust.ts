import { createHash, createPublicKey, type KeyObject } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { Ajv2020 } from 'ajv/dist/2020'
import { flattenedVerify } from 'jose'
import semver from 'semver'
import * as z from 'zod'

import { readOfficialArchive, maxTarballBytes, npmPackage } from '@cherrystudio/agent-plugin-format/archive'
import { distributionRepo } from '@cherrystudio/agent-plugin-format/extension'
import {
  isEngineRange,
  isReleaseVersion,
  type PluginTarget,
  readOfficialJson
} from '@cherrystudio/agent-plugin-format/manifest'
import { mapWorkerSlots } from '@cherrystudio/agent-plugin-format/workerSlots'

import { approvals, type Catalog, catalogSchema, type ExecutionApprovals, type Release } from './contracts'

// Changing this pin requires a reviewed host release.
export function pinnedCatalogKey() {
  return createPublicKey({
    key: Buffer.from('MCowBQYDK2VwAyEAVgLKZ55ZNxeQJaPazl/LMjiWDdGqFjRuUdkBqzEbwV0=', 'base64'),
    format: 'der',
    type: 'spki'
  })
}

export const maxCatalogBytes = 2 * 1024 * 1024
const catalogBase = `https://raw.githubusercontent.com/${distributionRepo}/catalog/`
export const catalogUrl = catalogBase + 'catalog.json'
export const approvalsUrl = catalogBase + 'approvals.json'
const validate = new Ajv2020({ ownProperties: true }).compile<Catalog>(catalogSchema)
export const catalogHeader = { alg: 'Ed25519', typ: 'cherry-catalog-v1' } as const
export const approvalsHeader = { alg: 'Ed25519', typ: 'cherry-plugin-approvals-v1' } as const
const encoded = z.string().regex(/^[A-Za-z0-9_-]+$/)
const envelope = z.strictObject({ protected: encoded, signature: encoded, payload: encoded })
type Archive = Pick<ReturnType<typeof readOfficialArchive>, 'manifest'>

type Target = Pick<Release, 'pluginId' | 'version'>

export function assetUrl(target: Target) {
  const name = npmPackage(target)
  return `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${target.version}.tgz`
}

export function capabilityDigest({ manifest: { extension } }: Archive) {
  const access = {
    hostAccess: [...extension.hostAccess].sort(),
    native: Object.keys(extension.native).sort(),
    workers: extension.workers && {
      protocol: extension.workers.protocol,
      ...mapWorkerSlots((slot) => extension.workers?.[slot]?.id)
    }
  }
  return createHash('sha256').update(JSON.stringify(access)).digest('hex')
}

async function authenticate(raw: Uint8Array, key: KeyObject, expected: typeof catalogHeader | typeof approvalsHeader) {
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519')
    throw new Error('Expected a pinned public Ed25519 key')
  const signed = envelope.parse(readOfficialJson(raw, maxCatalogBytes))
  if (signed.protected !== Buffer.from(JSON.stringify(expected)).toString('base64url'))
    throw new Error('Unexpected signature header')
  if (Buffer.from(signed.signature, 'base64url').toString('base64url') !== signed.signature)
    throw new Error('Noncanonical signature')
  const { payload } = await flattenedVerify(signed, key, { algorithms: [expected.alg] })
  return readOfficialJson(payload, maxCatalogBytes)
}

export function eligibleApprovals(catalog: Catalog, entries: ExecutionApprovals['entries']) {
  const targets = new Map(catalog.releases.map((r) => [r.assetUrl, r]))
  const seen = new Set<string>()
  return entries.filter((entry) => {
    const release = targets.get(assetUrl(entry))
    if (
      !release ||
      release.pluginId !== entry.pluginId ||
      release.version !== entry.version ||
      release.integrity !== entry.integrity ||
      revoked(catalog, release) ||
      semver.lt(release.version, catalog.minimumSafeVersions[release.pluginId])
    )
      return false
    if (seen.has(release.assetUrl)) throw new Error('Duplicate execution approval')
    seen.add(release.assetUrl)
    return true
  })
}

// Older signed checkpoints can carry a Worker flag. Never propagate it into the next signature.
const signedApprovals = approvals.extend({
  entries: z.array(
    approvals.shape.entries.element
      .extend({ worker: z.boolean().optional() })
      .transform(({ pluginId, version, integrity, live }) => ({ pluginId, version, integrity, live }))
  )
})

export async function verifyApprovals(raw: Uint8Array, key: KeyObject, catalog: Catalog) {
  const { sequence, entries } = signedApprovals.parse(await authenticate(raw, key, approvalsHeader))
  if (sequence !== catalog.sequence) throw new Error('Stale execution approvals')
  return { sequence, entries: eligibleApprovals(catalog, entries) }
}

function checkCatalog(value: unknown) {
  if (!validate(value)) throw new Error('Invalid release catalog')
  const seen = new Set<string>()
  for (const release of value.releases) {
    const { version, pluginId, engines } = release
    const tag = assetUrl(release)
    if (
      seen.has(tag) ||
      release.assetUrl !== tag ||
      release.tarballLength > maxTarballBytes ||
      !isReleaseVersion(version) ||
      !(pluginId in value.minimumSafeVersions) ||
      !isEngineRange(engines.cherry) ||
      !isEngineRange(engines.sdk) ||
      (release.channel === 'stable' && semver.prerelease(version))
    )
      throw new Error('Invalid release target')
    seen.add(tag)
  }
  for (const version of Object.values(value.minimumSafeVersions)) {
    if (!isReleaseVersion(version)) throw new Error('Invalid security floor')
  }
  return value
}

function revoked(catalog: Catalog, item: Catalog['revocations'][number]) {
  return catalog.revocations.some((r) => r.pluginId === item.pluginId && r.integrity === item.integrity)
}

// A cached, expired catalog still constrains the next update. Never use it for admission.
export async function readCatalogCheckpoint(raw: Uint8Array, key: KeyObject) {
  return checkCatalog(await authenticate(raw, key, catalogHeader))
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
  const targets = new Map(current.releases.map((r) => [assetUrl(r), r]))
  for (const release of previous.releases) {
    if (!isDeepStrictEqual(release, targets.get(assetUrl(release)))) throw new Error('Removed or replaced release')
  }
}

export function isCatalogExpired(catalog: Catalog) {
  return catalog.expiresAt <= Date.now() / 1000
}

export async function verifyCatalog(raw: Uint8Array, key: KeyObject, previous?: Uint8Array) {
  const current = await readCatalogCheckpoint(raw, key)
  if (previous) checkProgress(current, await readCatalogCheckpoint(previous, key))
  if (isCatalogExpired(current)) throw new Error('Expired catalog')
  return current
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
    key: KeyObject
    catalog: Uint8Array
    previous?: Uint8Array
    request: ReleaseRequest
    bytes: Uint8Array
  },
  use: ReleaseUse = 'admission'
) {
  const { key, request, bytes } = input
  const current =
    use === 'resume' && !input.previous
      ? await readCatalogCheckpoint(input.catalog, key)
      : await verifyCatalog(input.catalog, key, input.previous)
  const release = selectRelease(current, request)
  if (bytes.byteLength !== release.tarballLength) throw new Error('Release length mismatch')
  const archive = readOfficialArchive(bytes, { integrity: release.integrity, target: request })
  const { manifest } = archive
  if (
    manifest.pluginId !== release.pluginId ||
    manifest.version !== release.version ||
    !isDeepStrictEqual(manifest.extension.engines, release.engines) ||
    capabilityDigest(archive) !== release.capabilityDigest
  ) {
    throw new Error('Release metadata mismatch')
  }
  return { ...archive, release, sequence: current.sequence, expiresAt: current.expiresAt }
}

export function releaseAvailable(current: Catalog, release: Release, host: Omit<ReleaseRequest, keyof Target>) {
  return (
    release.channel === host.channel &&
    (release.platform === 'universal' || release.platform === host.platform) &&
    !revoked(current, release) &&
    semver.gte(release.version, current.minimumSafeVersions[release.pluginId])
  )
}

export function selectRelease(current: Catalog, request: ReleaseRequest) {
  const release = current.releases.find((r) => r.pluginId === request.pluginId && r.version === request.version)
  if (!release || !releaseAvailable(current, release, request)) throw new Error('Release unavailable')
  return release
}
