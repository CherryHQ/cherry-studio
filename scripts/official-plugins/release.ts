import { createPrivateKey, createPublicKey } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import { FlattenedSign } from 'jose'
import semver from 'semver'

import { maxTarballBytes, npmPackage } from '@cherrystudio/agent-plugin-format/archive'
import { readOfficialJson } from '@cherrystudio/agent-plugin-format/manifest'

import {
  approvals,
  type Catalog,
  type ExecutionApprovals,
  type Release
} from '../../src/main/features/plugins/package/official/contracts'
import {
  approvalsHeader,
  eligibleApprovals,
  verifyApprovals,
  assetUrl,
  capabilityDigest,
  catalogHeader,
  maxCatalogBytes,
  readCatalogCheckpoint,
  pinnedCatalogKey,
  verifyCatalog
} from '../../src/main/features/plugins/package/official/trust'
import { inspectReleaseArchive, npmMetadata, readRegularFile } from './package'
import { releaseTarget, versionedPlugins } from './target'

function required(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

function publicKey() {
  return createPublicKey(required('PLUGIN_CATALOG_PUBLIC_KEY'))
}

async function sign(payload: Buffer, header: typeof approvalsHeader | typeof catalogHeader = catalogHeader) {
  const key = createPrivateKey(required('PLUGIN_SIGNING_KEY'))
  if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).equals(publicKey()))
    throw new Error('Wrong catalog signing key')
  return new FlattenedSign(payload).setProtectedHeader(header).sign(key)
}

function packageRelease(path: string, sourceSha: string): Release {
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) throw new Error('Expected full source commit SHA')
  const bytes = readRegularFile(path, maxTarballBytes)
  const archive = inspectReleaseArchive(bytes)
  const { manifest, integrity } = archive
  const target = process.env.PLUGIN_ID !== undefined ? releaseTarget(required('PLUGIN_ID')) : undefined
  target?.check(archive.inventory)
  if (!isDeepStrictEqual(archive.metadata, npmMetadata(manifest, sourceSha, target?.directory)))
    throw new Error('Unexpected npm package identity')
  return {
    pluginId: manifest.pluginId,
    version: manifest.version,
    sourceSha,
    integrity,
    tarballLength: bytes.length,
    channel: semver.prerelease(manifest.version) ? 'preview' : 'stable',
    platform: 'universal',
    engines: manifest.extension.engines,
    capabilityDigest: capabilityDigest(archive),
    assetUrl: assetUrl(manifest)
  }
}

async function updateCatalog(action: string, previous: string, out: string, args: string[]) {
  const key = publicKey()
  const checkpoint = previous === '-' ? undefined : readRegularFile(previous, maxCatalogBytes)
  if (!checkpoint && action !== 'append') throw new Error('Expected existing catalog')
  const current: Catalog = checkpoint
    ? await readCatalogCheckpoint(checkpoint, key)
    : {
        sequence: 0,
        expiresAt: 0,
        releases: [],
        minimumSafeVersions: {},
        revocations: []
      }
  // A push may have succeeded even though the runner missed the public readback.
  async function replay(bytes: Buffer) {
    const { sequence, expiresAt } = await verifyCatalog(bytes, key)
    writeFileSync(out, bytes, { flag: 'wx' })
    return { sequence, expiresAt }
  }

  const [first, second] = args
  if (action === 'append' && args.length >= 2 && args.length % 2 === 0) {
    let added = false
    for (let i = 0; i < args.length; i += 2) {
      const release = packageRelease(args[i], args[i + 1])
      if (checkpoint && current.releases.some((entry) => isDeepStrictEqual(entry, release))) {
        if (
          current.revocations.some((r) => r.pluginId === release.pluginId && r.integrity === release.integrity) ||
          semver.lt(release.version, current.minimumSafeVersions[release.pluginId])
        )
          throw new Error('Release unavailable')
        continue
      }
      current.releases.push(release)
      current.minimumSafeVersions[release.pluginId] ??= release.version
      added = true
    }
    if (!added && checkpoint) return replay(checkpoint)
  } else if (action === 'revoke' && args.length === 2) {
    const target = current.releases.find((r) => r.pluginId === first && r.integrity === second)
    if (!target) throw new Error('Unknown revocation target')
    if (checkpoint && current.revocations.some((r) => r.pluginId === first && r.integrity === second))
      return replay(checkpoint)
    current.revocations.push({ pluginId: first, integrity: second })
  } else if (action === 'floor' && args.length === 2) {
    if (!current.releases.some((r) => r.pluginId === first && r.version === second))
      throw new Error('Unknown floor target')
    current.minimumSafeVersions[first] = second
  } else if (action !== 'renew' || args.length !== 0) {
    throw new Error('Expected append <archive> <source-sha>, revoke <id> <digest>, floor <id> <version> or renew')
  }
  current.sequence++
  // Keep a valid far-future expiresAt for older clients without creating a 30-day renewal cliff.
  current.expiresAt = Math.floor(Date.now() / 1000) + 10 * 365 * 86400
  const envelope = await sign(Buffer.from(JSON.stringify(current)))
  if (action === 'append' || action === 'floor') {
    // Leave room to revoke every remaining digest, even across sequence digit boundaries.
    const revoked = new Set(current.revocations.map((r) => r.pluginId + ':' + r.integrity))
    const revocations = [...current.revocations]
    for (const { pluginId, integrity } of current.releases) {
      if (!revoked.has(pluginId + ':' + integrity)) revocations.push({ pluginId, integrity })
    }
    const worstCase = { ...current, sequence: Number.MAX_SAFE_INTEGER, expiresAt: Number.MAX_SAFE_INTEGER, revocations }
    const payload = Buffer.from(JSON.stringify(worstCase)).toString('base64url')
    if (Buffer.byteLength(JSON.stringify({ ...envelope, payload })) > maxCatalogBytes)
      throw new Error('Insufficient catalog space for emergency revocations')
  }
  const signed = Buffer.from(JSON.stringify(envelope))
  await verifyCatalog(signed, key, checkpoint)
  writeFileSync(out, signed, { flag: 'wx' })
  return { sequence: current.sequence, expiresAt: current.expiresAt }
}

async function signApprovals(path: string, out: string, previous: string[]) {
  const key = publicKey()
  const current = await verifyCatalog(readRegularFile(path, maxCatalogBytes), key)
  const input = process.env.PLUGIN_APPROVALS
  let entries: ExecutionApprovals['entries'] = []
  if (input) {
    entries = approvals.shape.entries.parse(readOfficialJson(Buffer.from(input), maxCatalogBytes))
    if (eligibleApprovals(current, entries).length !== entries.length) throw new Error('Unavailable approval target')
  } else if (previous.length) {
    const old = await readCatalogCheckpoint(readRegularFile(previous[0], maxCatalogBytes), key)
    if (old.sequence + 1 !== current.sequence) throw new Error('Unexpected prior catalog')
    const prior = await verifyApprovals(readRegularFile(previous[1], maxCatalogBytes), key, old)
    entries = eligibleApprovals(current, prior.entries)
  }
  const payload = Buffer.from(JSON.stringify({ sequence: current.sequence, entries }))
  const bytes = Buffer.from(JSON.stringify(await sign(payload, approvalsHeader)))
  await verifyApprovals(bytes, key, current)
  writeFileSync(out, bytes, { flag: 'wx' })
  return { sequence: current.sequence, approved: entries.length }
}

async function run([command, ...args]: string[]) {
  if (command === 'targets' && args.length === 0) return versionedPlugins()
  if (command === 'verify-pin' && args.length === 0) {
    if (!publicKey().equals(pinnedCatalogKey())) throw new Error('Unexpected catalog public key')
    return { verified: true }
  }
  const [first, second, ...rest] = args
  if (command === 'approvals' && (args.length === 2 || args.length === 4)) return signApprovals(first, second, rest)
  if (command === 'sequence' && args.length === 1) {
    return (await readCatalogCheckpoint(readRegularFile(first, maxCatalogBytes), publicKey())).sequence
  }
  if (command === 'check' && args.length === 2) {
    const release = packageRelease(first, second)
    return { name: npmPackage(release), ...release }
  }
  if (first && second && ['append', 'revoke', 'floor', 'renew'].includes(command)) {
    return updateCatalog(command, first, second, rest)
  }
  throw new Error(
    'Expected targets, verify-pin, approvals <catalog> <output> [previous-catalog previous-approvals], sequence <catalog>, check <archive> <source-sha> or append|renew|revoke|floor <previous-catalog|-> <output> [args]'
  )
}

run(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Release command failed')
    process.exitCode = 1
  })
