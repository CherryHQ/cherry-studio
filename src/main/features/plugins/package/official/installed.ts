import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { application } from '@application'

import { validatePluginName } from '../containment'
import { maxArchiveBytes } from './archive'
import type { OfficialPayload, VerifiedPackage } from './OfficialPluginClient'
import { maxSignatureBytes, nativePayload } from './trust'

export function contentDigest(pkg: VerifiedPackage) {
  return createHash('sha256').update(nativePayload(pkg.archive, pkg.release.sourceSha)).digest('hex')
}

export function officialRoot(id: string) {
  if (!id.startsWith('cherry.') || !validatePluginName(id)) throw new Error('Invalid official identity')
  return application.getPath('feature.plugins.packages', id)
}

export async function packagePath(id: string, digest: string) {
  const root = officialRoot(id)
  if (!/^[0-9a-f]{64}$/.test(digest) || !(await lstat(root)).isDirectory())
    throw new Error('Invalid official package path')
  return join(root, digest)
}

async function readAsset(file: string, limit: number) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid official asset')
  return readFile(file)
}

export async function readPayload(id: string, digest: string): Promise<OfficialPayload> {
  const dir = await packagePath(id, digest)
  if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid official package')
  return {
    bytes: await readAsset(join(dir, 'package.cherry'), maxArchiveBytes),
    signature: await readAsset(join(dir, 'package.cherry.jws'), maxSignatureBytes)
  }
}

// Keep the signed pair intact. The generic package parser must never discover a native entry on disk.
export async function stagePayload(pkg: VerifiedPackage) {
  const id = pkg.release.pluginId
  const digest = contentDigest(pkg)
  const root = officialRoot(id)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = await packagePath(id, digest)
  // A crash before the SQLite commit can leave this exact, unreferenced content behind.
  try {
    const existing = await readPayload(id, digest)
    if (!Buffer.from(existing.bytes).equals(pkg.bytes) || !Buffer.from(existing.signature).equals(pkg.signature))
      throw new Error('Conflicting staged package')
    return dir
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const temp = await mkdtemp(join(root, '.stage-'))
  try {
    await writeFile(join(temp, 'package.cherry'), pkg.bytes, { mode: 0o600 })
    await writeFile(join(temp, 'package.cherry.jws'), pkg.signature, { mode: 0o600 })
    await rename(temp, dir)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
  return dir
}
