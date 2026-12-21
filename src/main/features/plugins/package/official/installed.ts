import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { application } from '@application'
import { officialPackageDigestSchema } from '@shared/utils/officialPluginModule'

import { validatePluginName } from '../containment'
import { maxTarballBytes } from './archive'
import type { OfficialPayload } from './OfficialPluginClient'

export function officialRoot(id: string) {
  if (!id.startsWith('cherry.') || !validatePluginName(id)) throw new Error('Invalid official identity')
  return application.getPath('feature.plugins.packages', id)
}

export async function packagePath(id: string, digest: string) {
  const root = officialRoot(id)
  if (!officialPackageDigestSchema.safeParse(digest).success || !(await lstat(root)).isDirectory())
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
    bytes: await readAsset(join(dir, 'package.tgz'), maxTarballBytes)
  }
}

// The generic package parser must never discover a native entry on disk.
export async function stagePayload(id: string, digest: string, bytes: Uint8Array) {
  const root = officialRoot(id)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = await packagePath(id, digest)
  // A portable install can leave files here before its row commits. Uninstall removes the entire root.
  const entries = await readdir(root)
  if (entries.some((name) => name !== digest)) throw new Error('Plugin identity already occupied')
  if (entries.includes(digest)) {
    // Retry a crash before the SQLite commit only for the exact staged payload.
    const existing = await readPayload(id, digest)
    if ((await readdir(dir)).length !== 1) throw new Error('Plugin identity already occupied')
    if (!Buffer.from(existing.bytes).equals(bytes)) throw new Error('Conflicting staged package')
    return dir
  }
  // Keep partial writes on the same volume but outside the identity directory across crashes.
  const temp = await mkdtemp(join(dirname(root), '.stage-'))
  try {
    await writeFile(join(temp, 'package.tgz'), bytes, { mode: 0o600 })
    await rename(temp, dir)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
  return dir
}
