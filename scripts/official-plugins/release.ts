import { createPrivateKey, createPublicKey } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { basename } from 'node:path'

import { FlattenedSign } from 'jose'
import semver from 'semver'

import { inspectOfficialArchive, maxArchiveBytes } from '../../src/main/features/plugins/package/official/archive'
import type { Catalog, Release } from '../../src/main/features/plugins/package/official/contracts'
import {
  assetUrl,
  capabilityDigest,
  headers,
  maxCatalogBytes,
  maxSignatureBytes,
  nativePayload,
  pinnedReleaseKeys,
  readCatalogCheckpoint,
  releaseTag,
  verifyCatalog,
  verifyNativeSignature
} from '../../src/main/features/plugins/package/official/trust'
import { readRegularFile } from './package'

function required(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

function publicKeys() {
  return {
    native: createPublicKey(required('PLUGIN_NATIVE_PUBLIC_KEY')),
    catalog: createPublicKey(required('PLUGIN_CATALOG_PUBLIC_KEY'))
  }
}

// Each protected job supplies just its own signing key. Never accept key material on the command line.
async function sign(role: keyof typeof headers, payload: Buffer) {
  const key = createPrivateKey(required('PLUGIN_SIGNING_KEY'))
  if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).equals(publicKeys()[role]))
    throw new Error(`Wrong ${role} signing key`)
  return new FlattenedSign(payload).setProtectedHeader(headers[role]).sign(key)
}

async function packageRelease(path: string, sourceSha: string, create: boolean): Promise<Release> {
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) throw new Error('Expected full source commit SHA')
  const bytes = readRegularFile(path, maxArchiveBytes)
  const archive = inspectOfficialArchive(bytes)
  const { manifest, sha256, fileName } = archive
  if (basename(path) !== fileName) throw new Error('Unexpected release filename')
  const signaturePath = path + '.jws'
  let signature: Buffer
  if (create) {
    const result = await sign('native', nativePayload(archive, sourceSha))
    signature = Buffer.from(JSON.stringify({ protected: result.protected, signature: result.signature }))
  } else {
    signature = readRegularFile(signaturePath, maxSignatureBytes)
  }
  await verifyNativeSignature(archive, sourceSha, signature, publicKeys())
  if (create) writeFileSync(signaturePath, signature, { flag: 'wx' })
  return {
    pluginId: manifest.pluginId,
    version: manifest.version,
    channel: semver.prerelease(manifest.version) ? 'preview' : 'stable',
    platform: 'universal',
    sourceSha,
    engines: manifest.extension.engines,
    capabilityDigest: capabilityDigest(archive),
    assetUrl: assetUrl(manifest),
    length: bytes.length,
    sha256
  }
}

async function updateCatalog(action: string, previous: string, out: string, args: string[]) {
  const keys = publicKeys()
  const checkpoint = previous === '-' ? undefined : readRegularFile(previous, maxCatalogBytes)
  if (!checkpoint && action !== 'append') throw new Error('Expected existing catalog')
  const current: Catalog = checkpoint
    ? await readCatalogCheckpoint(checkpoint, keys)
    : {
        sequence: 0,
        expiresAt: 0,
        releases: [],
        minimumSafeVersions: {},
        revocations: []
      }
  const [first, second] = args
  if (action === 'append' && args.length === 2) {
    const release = await packageRelease(first, second, false)
    current.releases.push(release)
    current.minimumSafeVersions[release.pluginId] ??= release.version
  } else if (action === 'revoke' && args.length === 2) {
    const target = current.releases.find((r) => r.pluginId === first && r.sha256 === second)
    if (!target || current.revocations.some((r) => r.pluginId === first && r.sha256 === second))
      throw new Error('Expected an unrevoked target')
    current.revocations.push({ pluginId: first, sha256: second })
  } else if (action === 'floor' && args.length === 2) {
    if (!current.releases.some((r) => r.pluginId === first && r.version === second))
      throw new Error('Unknown floor target')
    current.minimumSafeVersions[first] = second
  } else if (action !== 'renew' || args.length !== 0) {
    throw new Error('Expected append <archive> <source-sha>, revoke <id> <digest>, floor <id> <version> or renew')
  }
  current.sequence++
  current.expiresAt = Math.floor(Date.now() / 1000) + 30 * 86400
  const signed = Buffer.from(JSON.stringify(await sign('catalog', Buffer.from(JSON.stringify(current)))))
  await verifyCatalog(signed, keys, checkpoint)
  writeFileSync(out, signed, { flag: 'wx' })
  return { sequence: current.sequence, expiresAt: current.expiresAt }
}

async function run([command, ...args]: string[]) {
  if (command === 'verify-pins' && args.length === 0) {
    const pins = pinnedReleaseKeys()
    const configured = publicKeys()
    for (const role of ['native', 'catalog'] as const) {
      if (!configured[role].equals(pins[role])) throw new Error(`Unexpected ${role} public key`)
    }
    return { verified: true }
  }
  const [first, second, ...rest] = args
  if ((command === 'sign' || command === 'check') && args.length === 2) {
    const release = await packageRelease(first, second, command === 'sign')
    return { tag: releaseTag(release), ...release }
  }
  if (first && second && ['append', 'revoke', 'floor', 'renew'].includes(command)) {
    return updateCatalog(command, first, second, rest)
  }
  throw new Error(
    'Expected verify-pins, sign|check <archive> <source-sha> or append|renew|revoke|floor <previous-catalog|-> <output> [args]'
  )
}

run(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Release command failed')
    process.exitCode = 1
  })
